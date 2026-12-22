# Now Playing
<p align="center">
<img width="240" height="240" alt="Square310x310Logo" src="https://github.com/user-attachments/assets/656b6ef1-491b-460d-ab8b-39ebf8e8c7dc" />
</p>

A widget that displays what's currently playing for the user

---

⚠️ **Important Note**  
This project works best with the **desktop application** for the supported media players.

---

![Image preview](https://github.com/JalenDmarion25/spotify-now-playing-v2/blob/main/visual_example.png?raw=true)

![gif_preview](https://github.com/JalenDmarion25/spotify-now-playing-v2/blob/main/20250916-0317-48.0952624.gif?raw=true)

## Supported Applications
- Spotify  
- Apple Music  
- YouTube Music  

### Support / Bug Reports
To report a bug, please contact **JalenProgramming@gmail.com**.

## Spotify API authentication

Spotify API mode uses Authorization Code with PKCE. Copy
`src-tauri/.env.example` to `src-tauri/.env`, fill in the Client ID from your
Spotify Developer Dashboard, and register the redirect URI
`http://127.0.0.1:5173/callback` for your app. Do not add a client secret or
commit the real `.env`.

The widget refreshes the access token approximately one minute before expiry.
If the API returns 401 before expiry, it forces one refresh and retries once.
Network errors, 429 and temporary API failures retain the session and retry
automatically, using exponential backoff (up to 60 seconds) and any longer
Spotify Retry-After value. Manual refresh uses the same retry gate. A missing
or revoked refresh token, or a second 401 after refreshing, requires a new
Spotify login. Invalid client configuration is reported without deleting tokens.

Credentials are stored in the Tauri application-local data directory under
`spotify/token.json` (not the repository); the cache is replaced after successful
refresh and retains the old refresh token if the response omits a replacement.
A failed cache write is logged and retried while the application is running.
Tokens are not encrypted at rest; keep access to the OS user profile restricted.

### Build and verify on Windows

From the project root, with Node.js, Rust and Tauri's Windows prerequisites
installed, and with the `.env` configured as above:

```powershell
npm ci
cargo test --locked --manifest-path src-tauri/Cargo.toml spotify_session::tests
npm run tauri -- dev
```

Regression tests in `src-tauri/src/spotify_session.rs` use fake token fixtures
and a local loopback HTTP server (no real Spotify account is needed).

Manual checks using a real Spotify developer app:

1. Connect in Spotify API mode, play music, and leave the app running for at
   least 65 minutes. Change tracks before and after the first refresh.
2. Restart the app and verify it restores the saved session without a browser.
3. Disconnect networking after playback starts, wait for a retry message,
   reconnect networking, and verify that playback resumes automatically.
4. Suspend and resume Windows; verify the widget recovers after waking.
5. Revoke access in Spotify account settings, wait for the next refresh (or
   restart with an expired token), and verify that the app asks to reconnect.
6. Switch between Spotify API and Windows GSMTC (Spotify, Apple Music and
   YouTube Music), and verify artwork, widget display and export still work.

The supplied archive contained a legacy credential cache. It is intentionally
excluded from the updated archive. If it was committed or shared, revoke the
previous Spotify authorization and remove the file from Git history as needed.
