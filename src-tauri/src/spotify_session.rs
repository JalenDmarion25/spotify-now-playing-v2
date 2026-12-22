//! Serialized Spotify requests, OAuth refresh, and shared retry policy.
//! rspotify still provides the PKCE login and playback/token models. Direct HTTP
//! here makes OAuth error codes and Retry-After headers available to the policy.
use chrono::{Duration as ChronoDuration, Utc};
use reqwest::{Client, Response, StatusCode};
use rspotify::{model::CurrentlyPlayingContext, Token};
use serde::Deserialize;
use std::{fs, path::{Path, PathBuf}, time::{Duration, Instant}};
use tokio::sync::Mutex;

const REFRESH_URL: &str = "https://accounts.spotify.com/api/token";
const PLAYBACK_URL: &str = "https://api.spotify.com/v1/me/player/currently-playing";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const REFRESH_MARGIN: i64 = 60;

#[derive(Debug)]
pub(crate) enum SpotifyError {
    Reauthorize(&'static str),
    Retry { reason: String, after: Option<Duration> },
}

impl SpotifyError {
    fn retry(reason: impl Into<String>) -> Self {
        Self::Retry { reason: reason.into(), after: None }
    }

    pub(crate) fn message(&self) -> &str {
        match self {
            Self::Reauthorize(reason) => reason,
            Self::Retry { reason, .. } => reason,
        }
    }

    pub(crate) fn delay(&self) -> Duration {
        match self {
            Self::Retry { after: Some(delay), .. } => *delay,
            _ => Duration::from_secs(2),
        }
    }
}

fn retry_after(response: &Response) -> Duration {
    // Spotify returns Retry-After as a number of seconds. Use a conservative
    // fallback if a proxy strips the header. Do not cap a server-provided delay.
    let seconds = response.headers().get("retry-after")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse::<u64>().ok())
        .unwrap_or(30);
    Duration::from_secs(seconds.max(1))
}

fn http_error(response: &Response, operation: &str) -> SpotifyError {
    if response.status() == StatusCode::TOO_MANY_REQUESTS {
        SpotifyError::Retry {
            reason: format!("{operation}: Spotify rate limited the request (429)"),
            after: Some(retry_after(response)),
        }
    } else {
        SpotifyError::retry(format!("{operation}: HTTP {}", response.status().as_u16()))
    }
}

fn refresh_due(token: &Token) -> bool {
    token.access_token.is_empty() || token.expires_at.as_ref().map_or(true, |expiry| {
        expiry.signed_duration_since(Utc::now()) <= ChronoDuration::seconds(REFRESH_MARGIN)
    })
}

#[derive(Deserialize)]
struct RefreshResponse {
    access_token: String,
    expires_in: i64,
    refresh_token: Option<String>,
    scope: Option<String>,
}

fn apply_refresh(token: &mut Token, response: RefreshResponse) -> Result<(), SpotifyError> {
    if response.access_token.is_empty() || response.expires_in <= 0 {
        return Err(SpotifyError::retry("Spotify returned an invalid refresh response"));
    }
    let lifetime = ChronoDuration::try_seconds(response.expires_in)
        .ok_or_else(|| SpotifyError::retry("Spotify returned an invalid expiry"))?;
    let expiry = Utc::now().checked_add_signed(lifetime)
        .ok_or_else(|| SpotifyError::retry("Spotify returned an invalid expiry"))?;
    token.access_token = response.access_token;
    token.expires_in = lifetime;
    token.expires_at = Some(expiry);
    if let Some(refresh) = response.refresh_token.filter(|value| !value.is_empty()) {
        token.refresh_token = Some(refresh);
    }
    if let Some(scope) = response.scope {
        token.scopes = scope.split_whitespace().map(String::from).collect();
    }
    Ok(())
}

fn write_cache(path: &Path, token: &Token) -> Result<(), String> {
    let bytes = serde_json::to_vec(token).map_err(|_| "Could not serialize Spotify token".to_string())?;
    // Write a complete file before replacing the old cache. Both files reside
    // in the application's local data folder, not in the repository.
    let temporary = path.with_extension("json.tmp");
    use std::io::Write;
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary).map_err(|e| format!("Open token cache: {e}"))?;
    file.write_all(&bytes).map_err(|e| format!("Write token cache: {e}"))?;
    file.sync_all().map_err(|e| format!("Sync token cache: {e}"))?;
    drop(file);
    fs::rename(&temporary, path).map_err(|e| format!("Replace token cache: {e}"))
}

pub(crate) fn clear_cache(path: &Path) -> Result<(), String> {
    for file in [path.to_path_buf(), path.with_extension("json.tmp")] {
        match fs::remove_file(file) {
            Ok(()) => {},
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {},
            Err(e) => return Err(format!("Remove Spotify token cache: {e}")),
        }
    }
    Ok(())
}

struct SessionState {
    token: Token,
    cache_dirty: bool,
    retry_at: Option<Instant>,
    failures: u32,
    terminal: bool,
}

pub(crate) struct SpotifySession {
    http: Client,
    client_id: String,
    cache_path: PathBuf,
    refresh_url: String,
    playback_url: String,
    state: Mutex<SessionState>,
}

impl SpotifySession {
    pub(crate) fn new(client_id: String, cache_path: PathBuf, token: Token) -> Self {
        let cache_dirty = match write_cache(&cache_path, &token) {
            Ok(()) => false,
            Err(error) => {
                eprintln!("[spotify] {error}; will retry saving");
                true
            }
        };
        Self {
            http: Client::new(),
            client_id,
            cache_path,
            refresh_url: REFRESH_URL.into(),
            playback_url: PLAYBACK_URL.into(),
            state: Mutex::new(SessionState {
                token, cache_dirty, retry_at: None, failures: 0, terminal: false,
            }),
        }
    }

    // All requests, including manual fetches, use this lock. A single refresh
    // can rotate the refresh token; no competing request can use the old one.
    pub(crate) async fn current_playing(&self) -> Result<Option<CurrentlyPlayingContext>, SpotifyError> {
        let mut state = self.state.lock().await;
        if state.terminal {
            return Err(SpotifyError::Reauthorize("Spotify authorization expired; reconnect your account"));
        }
        if let Some(remaining) = state.retry_at.and_then(|at| at.checked_duration_since(Instant::now())) {
            return Err(SpotifyError::Retry {
                reason: "Waiting to retry Spotify".to_string(),
                after: Some(remaining),
            });
        }
        self.persist(&mut state);
        let result = self.request(&mut state).await;
        match result {
            Ok(context) => {
                state.failures = 0;
                state.retry_at = None;
                Ok(context)
            }
            Err(SpotifyError::Reauthorize(reason)) => {
                state.terminal = true;
                if let Err(error) = clear_cache(&self.cache_path) {
                    eprintln!("[spotify] {error}");
                }
                Err(SpotifyError::Reauthorize(reason))
            }
            Err(SpotifyError::Retry { reason, after }) => {
                state.failures = state.failures.saturating_add(1);
                let backoff = Duration::from_secs(2_u64.pow(state.failures.min(6)).min(60));
                let delay = after.unwrap_or(backoff).max(backoff);
                state.retry_at = Instant::now().checked_add(delay);
                Err(SpotifyError::Retry { reason, after: Some(delay) })
            }
        }
    }

    fn persist(&self, state: &mut SessionState) {
        if state.cache_dirty {
            match write_cache(&self.cache_path, &state.token) {
                Ok(()) => state.cache_dirty = false,
                Err(error) => eprintln!("[spotify] {error}; will retry saving"),
            }
        }
    }

    async fn refresh(&self, state: &mut SessionState) -> Result<(), SpotifyError> {
        let refresh = state.token.refresh_token.as_deref()
            .filter(|value| !value.is_empty())
            .ok_or(SpotifyError::Reauthorize("Spotify refresh token is missing; reconnect your account"))?;
        let response = self.http.post(self.refresh_url.as_str())
            .timeout(REQUEST_TIMEOUT)
            .form(&[
                ("grant_type", "refresh_token"),
                ("refresh_token", refresh),
                ("client_id", self.client_id.as_str()),
            ])
            .send().await.map_err(|_| SpotifyError::retry("Spotify token refresh network error"))?;
        if !response.status().is_success() {
            if response.status() == StatusCode::BAD_REQUEST {
                // Never include raw responses or credentials in logs.
                let error = response.text().await.ok()
                    .and_then(|body| serde_json::from_str::<serde_json::Value>(&body).ok());
                return match error.as_ref().and_then(|body| body.get("error")).and_then(|v| v.as_str()) {
                    Some("invalid_grant") => Err(SpotifyError::Reauthorize("Spotify refresh token expired or was revoked; reconnect your account")),
                    Some("invalid_client") => Err(SpotifyError::retry("Spotify rejected the app client ID; check SPOTIFY_CLIENT_ID")),
                    _ => Err(SpotifyError::retry("Spotify token refresh returned HTTP 400")),
                };
            }
            return Err(http_error(&response, "Spotify token refresh"));
        }
        let body = response.text().await.map_err(|_| SpotifyError::retry("Could not read Spotify refresh response"))?;
        let replacement = serde_json::from_str(&body)
            .map_err(|_| SpotifyError::retry("Could not decode Spotify refresh response"))?;
        apply_refresh(&mut state.token, replacement)?;
        state.cache_dirty = true;
        self.persist(state);
        Ok(())
    }

    async fn get_playback(&self, token: &Token) -> Result<Response, SpotifyError> {
        self.http.get(self.playback_url.as_str())
            .query(&[("additional_types", "track,episode")])
            .bearer_auth(&token.access_token)
            .timeout(REQUEST_TIMEOUT)
            .send().await.map_err(|_| SpotifyError::retry("Spotify playback network error"))
    }

    async fn request(&self, state: &mut SessionState) -> Result<Option<CurrentlyPlayingContext>, SpotifyError> {
        if refresh_due(&state.token) {
            self.refresh(state).await?;
        }
        let mut response = self.get_playback(&state.token).await?;
        if response.status() == StatusCode::UNAUTHORIZED {
            // The server can reject an access token before its recorded expiry.
            // Force one refresh and retry once; never loop on 401.
            state.token.expires_at = None;
            self.refresh(state).await?;
            response = self.get_playback(&state.token).await?;
            if response.status() == StatusCode::UNAUTHORIZED {
                return Err(SpotifyError::Reauthorize("Spotify rejected the refreshed access token; reconnect your account"));
            }
        }
        if response.status() == StatusCode::NO_CONTENT {
            return Ok(None);
        }
        if !response.status().is_success() {
            return Err(http_error(&response, "Spotify playback"));
        }
        let body = response.text().await.map_err(|_| SpotifyError::retry("Could not read Spotify playback response"))?;
        serde_json::from_str(&body).map_err(|_| SpotifyError::retry("Could not decode Spotify playback response"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn token() -> Token {
        serde_json::from_value(serde_json::json!({
            "access_token": "old-access", "refresh_token": "old-refresh",
            "expires_in": 3600, "expires_at": (Utc::now() + ChronoDuration::seconds(3600)).to_rfc3339(),
            "scope": "user-read-currently-playing user-read-playback-state"
        })).unwrap()
    }

    #[test]
    fn refreshes_before_expiry() {
        let mut t = token();
        assert!(!refresh_due(&t));
        t.expires_at = Some(Utc::now() + ChronoDuration::seconds(30));
        assert!(refresh_due(&t));
        t.expires_at = None;
        assert!(refresh_due(&t));
    }

    #[test]
    fn preserves_refresh_token_when_omitted() {
        let mut t = token();
        apply_refresh(&mut t, RefreshResponse {
            access_token: "new-access".into(), expires_in: 3600, refresh_token: None, scope: None,
        }).unwrap();
        assert_eq!(t.access_token, "new-access");
        assert_eq!(t.refresh_token.as_deref(), Some("old-refresh"));
        assert!(!refresh_due(&t));
    }

    #[test]
    fn stores_rotated_refresh_token() {
        let mut t = token();
        apply_refresh(&mut t, RefreshResponse {
            access_token: "new-access".into(), expires_in: 3600,
            refresh_token: Some("new-refresh".into()), scope: Some("user-read-currently-playing".into()),
        }).unwrap();
        assert_eq!(t.refresh_token.as_deref(), Some("new-refresh"));
        assert!(t.scopes.contains("user-read-currently-playing"));
    }

    #[test]
    fn invalid_refresh_does_not_change_existing_token() {
        let mut t = token();
        assert!(apply_refresh(&mut t, RefreshResponse {
            access_token: "".into(), expires_in: 0, refresh_token: None, scope: None,
        }).is_err());
        assert_eq!(t.access_token, "old-access");
    }

    struct Fixture {
        session: SpotifySession,
        directory: PathBuf,
        server: Option<std::thread::JoinHandle<Vec<String>>>,
    }

    impl Fixture {
        fn new(token: Token, responses: Vec<&'static str>) -> Self {
            use std::io::{Read, Write};
            use std::net::TcpListener;
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            listener.set_nonblocking(true).unwrap();
            let base = format!("http://{}", listener.local_addr().unwrap());
            let directory = std::env::temp_dir().join(format!(
                "spotify-session-test-{}-{}", std::process::id(), listener.local_addr().unwrap().port()
            ));
            fs::create_dir_all(&directory).unwrap();
            let mut session = SpotifySession::new("test-client".into(), directory.join("token.json"), token);
            session.http = Client::builder().no_proxy().build().unwrap();
            session.refresh_url = format!("{base}/token");
            session.playback_url = format!("{base}/playing");
            let server = std::thread::spawn(move || {
                let mut requests = Vec::new();
                for response in responses {
                    let deadline = Instant::now() + Duration::from_secs(5);
                    let mut stream = loop {
                        match listener.accept() {
                            Ok((stream, _)) => break stream,
                            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock && Instant::now() < deadline => {
                                std::thread::sleep(Duration::from_millis(5));
                            }
                            Err(e) => panic!("mock server accept: {e}"),
                        }
                    };
                    stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                    let mut request = Vec::new();
                    let mut buffer = [0; 4096];
                    loop {
                        let n = stream.read(&mut buffer).unwrap();
                        assert!(n > 0);
                        request.extend_from_slice(&buffer[..n]);
                        if let Some(end) = request.windows(4).position(|window| window == b"\r\n\r\n") {
                            let headers = String::from_utf8_lossy(&request[..end]);
                            let length = headers.lines().find_map(|line| {
                                let (name, value) = line.split_once(':')?;
                                if name.eq_ignore_ascii_case("content-length") {
                                    value.trim().parse::<usize>().ok()
                                } else { None }
                            }).unwrap_or(0);
                            if request.len() >= end + 4 + length { break; }
                        }
                    }
                    requests.push(String::from_utf8(request).unwrap());
                    stream.write_all(response.as_bytes()).unwrap();
                }
                requests
            });
            Self { session, directory, server: Some(server) }
        }

        fn requests(&mut self) -> Vec<String> {
            self.server.take().unwrap().join().unwrap()
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.directory);
        }
    }

    const UNAUTHORIZED: &str = "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    const NO_CONTENT: &str = "HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n";
    const RATE_LIMIT: &str = "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 90\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    const SERVER_ERROR: &str = "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    const REFRESH_OK: &str = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 81\r\nConnection: close\r\n\r\n{\"access_token\":\"new-access\",\"expires_in\":3600,\"refresh_token\":\"rotated-refresh\"}";
    const INVALID_GRANT: &str = "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: 25\r\nConnection: close\r\n\r\n{\"error\":\"invalid_grant\"}";

    #[tokio::test]
    async fn unauthorized_forces_refresh_and_retries_once() {
        let mut fixture = Fixture::new(token(), vec![UNAUTHORIZED, REFRESH_OK, NO_CONTENT]);
        assert!(fixture.session.current_playing().await.unwrap().is_none());
        let requests = fixture.requests();
        assert!(requests[0].to_ascii_lowercase().contains("authorization: bearer old-access"));
        assert!(requests[1].contains("grant_type=refresh_token"));
        assert!(requests[1].contains("refresh_token=old-refresh"));
        assert!(requests[2].to_ascii_lowercase().contains("authorization: bearer new-access"));
        let saved: Token = serde_json::from_slice(&fs::read(fixture.directory.join("token.json")).unwrap()).unwrap();
        assert_eq!(saved.refresh_token.as_deref(), Some("rotated-refresh"));
    }

    #[tokio::test]
    async fn second_unauthorized_requires_login() {
        let mut fixture = Fixture::new(token(), vec![UNAUTHORIZED, REFRESH_OK, UNAUTHORIZED]);
        assert!(matches!(fixture.session.current_playing().await, Err(SpotifyError::Reauthorize(_))));
        assert!(matches!(fixture.session.current_playing().await, Err(SpotifyError::Reauthorize(_))));
        assert!(!fixture.directory.join("token.json").exists());
        assert_eq!(fixture.requests().len(), 3);
    }

    #[tokio::test]
    async fn revoked_refresh_token_clears_cache() {
        let mut t = token();
        t.expires_at = None;
        let mut fixture = Fixture::new(t, vec![INVALID_GRANT]);
        assert!(matches!(fixture.session.current_playing().await, Err(SpotifyError::Reauthorize(_))));
        assert!(!fixture.directory.join("token.json").exists());
        assert_eq!(fixture.requests().len(), 1);
    }

    #[tokio::test]
    async fn rate_limit_blocks_manual_requests_and_preserves_cache() {
        let mut fixture = Fixture::new(token(), vec![RATE_LIMIT]);
        let error = fixture.session.current_playing().await.unwrap_err();
        assert!(error.delay() >= Duration::from_secs(90));
        let error = fixture.session.current_playing().await.unwrap_err();
        assert!(error.delay() >= Duration::from_secs(89));
        assert!(fixture.directory.join("token.json").exists());
        assert_eq!(fixture.requests().len(), 1);
    }

    #[tokio::test]
    async fn transient_refresh_failure_keeps_credentials() {
        let mut t = token();
        t.expires_at = None;
        let mut fixture = Fixture::new(t, vec![SERVER_ERROR]);
        assert!(matches!(fixture.session.current_playing().await, Err(SpotifyError::Retry { .. })));
        let saved: Token = serde_json::from_slice(&fs::read(fixture.directory.join("token.json")).unwrap()).unwrap();
        assert_eq!(saved.refresh_token.as_deref(), Some("old-refresh"));
        assert_eq!(fixture.requests().len(), 1);
    }
    #[tokio::test]
    async fn expired_token_refreshes_without_initial_playback_request() {
        let mut t = token();
        t.expires_at = None;
        let mut fixture = Fixture::new(t, vec![REFRESH_OK, NO_CONTENT]);
        assert!(fixture.session.current_playing().await.unwrap().is_none());
        let requests = fixture.requests();
        assert!(requests[0].starts_with("POST /token"));
        assert!(requests[1].starts_with("GET /playing"));
    }

    #[tokio::test]
    async fn refresh_rate_limit_preserves_credentials_and_recovers() {
        let mut t = token();
        t.expires_at = None;
        let mut fixture = Fixture::new(t, vec![RATE_LIMIT, REFRESH_OK, NO_CONTENT]);
        let error = fixture.session.current_playing().await.unwrap_err();
        assert!(error.delay() >= Duration::from_secs(90));
        assert!(fixture.directory.join("token.json").exists());
        // Simulate the cooldown expiring without making the regression test wait 90 seconds.
        fixture.session.state.lock().await.retry_at = None;
        assert!(fixture.session.current_playing().await.unwrap().is_none());
        assert_eq!(fixture.requests().len(), 3);
    }

}
