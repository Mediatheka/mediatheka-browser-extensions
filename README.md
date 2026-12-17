# Mediatheka browser extension

<img src="extension/images/archivar.svg" width="64" height="64" alt="">

Mediatheka connects YouTube to your self-hosted Mediatheka server. On YouTube its buttons follow or request a channel, let administrators subscribe the server to it, and send a video to the server. You can also choose to send YouTube cookies to the server.

## Downloads

[GitHub Releases](https://github.com/Mediatheka/mediatheka-browser-extensions/releases) hosts **edge** prereleases for testing. The [latest release](https://github.com/Mediatheka/mediatheka-browser-extensions/releases/latest) becomes available after the first stable approval. Development builds stay private.

- **Firefox** — Install the signed `mediatheka-firefox.xpi` as described below. Edge and stable share an extension ID. A newer Mozilla listing can update an edge installation.
- **Chrome** — Extract `mediatheka-chrome.zip` to a permanent folder. Enable **Developer mode** at `chrome://extensions`, choose **Load unpacked** and select the folder containing `manifest.json`.
- **Safari on macOS** — Build from source using the instructions below. Local development signatures are unsuitable for public distribution.

## Chrome and Safari development builds

1. Build Chrome with `python3 scripts/desktop.py chrome`. In a Chrome test profile, open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked** and select `dist/chrome/extension`. Keep that directory in place. To test an update, replace its contents and choose **Reload**.
2. On macOS with Xcode and ImageMagick 7, run `python3 scripts/desktop.py safari`. Open the generated project under `dist/safari/Mediatheka` to build the containing app. The local bundle identifier is `dev.mediatheka.local.Mediatheka`, with `.Extension` appended for the extension. These identifiers are for development only. Open the built app, then enable Mediatheka under **Safari → Settings → Extensions**. Allow access to YouTube and each server you use. Keep a signed-in tab open for each Mediatheka server in the same Safari profile. Safari can omit session cookies from background requests, so the extension uses that tab to read account and archive data.

For Safari sign-in problems, open the extension settings and choose **Diagnose sign-in**. This compares the account check from the background and the open server tab. Only this manual check sends status labels to the local Mac log through Safari’s native messaging permission. `missing-403` means Mediatheka reported no authenticated session. `no-tab` means Safari supplied no matching regular tab. `denied-403` is a different refusal. The report excludes server addresses, names, credentials and response bodies.

Both commands create a ZIP and an unpacked directory. Use `--output` to choose a fresh destination. For a versioned build, pass `--version YYYY.M.D.N` using the matching edge build’s numeric version without leading zeroes. The macOS app and extension use the date as their marketing version and the run number as their build number. Without this option, the manifest provides the local base version.

The shared Manifest V3 code uses a background script on Safari and a service worker on Chrome. Writes use a temporary background tab on the selected server to check the signed-in account. Cookie transfer is manual in these builds. Automatic sync relies on Firefox’s persistent background page. The Safari project targets macOS. Mobile Safari and store distribution are outside this development build.

## Moving from the legacy Firefox extension

Firefox treats `firefox@mediatheka.eu` as a new extension. If you have build 2906 or earlier, note your server addresses, turn off automatic cookie sync and disable the old extension. Install the new one and reconnect each server. Your account library stays on the server. Grant cookie access again only if you want to send cookies.

## Firefox requirements

- Firefox 140 or later on desktop, or Firefox 142 or later on Android. Android support is experimental. Use YouTube in Firefox, outside the YouTube app.
- A Mediatheka server that your browser can reach over HTTP or HTTPS, by host name or IPv4 address. IPv6 addresses are not supported.
- A Mediatheka account in Firefox’s default container. Only an administrator can send YouTube cookies.

## Install

New releases on the [Releases](https://github.com/Mediatheka/mediatheka-browser-extensions/releases) page contain `mediatheka-firefox.xpi`, signed by Mozilla. For stable updates, choose a release without the prerelease badge. Choose an edge prerelease only to test it. Download the signed file, then in Firefox open **Add-ons Manager → gear menu → Install Add-on From File** and select the file. Firefox identifies the extension as `firefox@mediatheka.eu`.

## Configure

Open the settings with the gear button in the toolbar popup or from the extension's entry in the Add-ons Manager. The settings open in a tab.

1. Optionally enter a **Label**, at most 40 characters, to name the server in the popup, the settings and the menus on YouTube. Without one the address is shown; servers with the same label also show their address. Changing only the label keeps the sign-in and automatic cookie sync.
2. Enter the server URL, including any path prefix, for example `https://archivar.example.com/`.
3. Choose **Save** and grant access to this server’s host. Firefox grants host access across ports. The extension sends requests only to the configured server URL.
4. If you’re signed out, choose **Sign in**. Use your usual local password or single sign-on (OIDC). In Firefox and Chrome you can close the tab after signing in. In Safari leave it open.

You can also connect from the Mediatheka website. When you're signed in and the extension may access the server's host, the website can offer **Connect**. The extension then asks you to confirm the exact server address before making it the active server for YouTube. If the extension can't access the site yet, open the toolbar popup on the signed-in Mediatheka tab. Choose **Connect** next to the shown address and allow access to that host. The website learns only whether the extension is available, connecting, connected or failed. It never sees your account or your saved servers.

The toolbar shows your account on the selected server. When Firefox still has a valid session, the extension picks it up automatically, including after a restart. **Sign out** ends the YTA session for the website and extension. Your single sign-on provider may keep you signed in separately.

### Several servers

**+** adds another server. The server menu in the popup chooses the active server, which the popup's actions use. The buttons on YouTube then count across signed-in servers, and their menus act on the server you choose. **Remove server** deletes the selected server, ends its automatic cookie sync, forgets its remembered button states and removes the host permission once no other saved server uses that host. A connection saved by an earlier version appears as the first server.

### On YouTube

Mediatheka buttons are hidden while you’re signed out. The extension uses Firefox’s default container. Private windows and other containers cannot use that connection.

- **Follow** or **Unfollow** adds the channel to your library or removes it; following downloads nothing. When the server does not have the channel yet, other accounts see **Request channel**, then **Request pending** until an administrator decides. Administrators see no Follow button for a channel the server does not have.
- **Subscribe** or **Unsubscribe**, for administrators only, makes the server download the channel with its default retention, or stop.
- **Archive**, available to administrators on video pages, queues the video for storage on your Mediatheka server. It shows **Added to queue** while the video waits in the queue. When the server already holds the video, the button shows **Open in Mediatheka**, for every account, and opens it there.

- On a playlist page, **Subscribe** queues the whole playlist and downloads future additions. **Unsubscribe** stops future checks. Both actions require an administrator. The extension opens a temporary background tab on your server to submit the change.
- **Add audiobook** opens the add dialog for a video or playlist. It appears only for administrators on servers with audiobooks enabled.

Returning to the YouTube tab refreshes the buttons. Visible pages also check for account changes every 30 seconds. When the row has too little room, the buttons show only their icons.

With several servers, **Follow 1/3** means you follow the channel on one of the three signed-in servers that offer the action. The arrow opens a menu where you choose a server. Choosing an entry leaves the active server unchanged.

**My channel requests** lists your channel requests with their status and the reason the server gave.

### YouTube cookies

As an administrator, **Send** asks for permission to read YouTube cookies and then sends the cookies of Firefox's default container to the active server. YouTube cookies grant access to your YouTube account, so send them only to servers you trust.

**Automatic cookie sync** is off by default and bound to one server and administrator. YouTube renews its sign-in cookies while you use it, which makes the copy on the server expire. Turning the option on sends the cookies once, like **Send**, without checking that the browser is signed in to YouTube. After that the extension sends them again whenever a YouTube sign-in cookie changes, at most every 5 minutes and once after Firefox starts; these automatic sends never happen while the browser is signed out of YouTube. A change of account or server address, loss of permission or an expired session can turn it off. Check the destination before opting in again. Temporary failures, such as an unreachable server, do not. The settings page shows the time of the last automatic send or the reason it failed.

## Update

Download `mediatheka-firefox.xpi` from a newer release and install it the same way. Upgrading from token login preserves your servers and labels and clears locally stored API tokens. Server-side tokens remain valid for other clients. Review your account on each server and opt in again if you want automatic cookie sync.

## Uninstall and rollback

Remove the extension in the Add-ons Manager to delete its saved settings and button states. You can revoke previously uploaded YouTube cookies separately in the server settings.

To go back to an earlier version, remove the extension, install the earlier release's signed file and set up your servers again.

## Privacy and network connections

The extension connects only to the servers you save; it sends nothing to the developer or to third parties and contains no analytics. Fonts and icons are bundled.

- **Stored in Firefox** — server URLs, labels, consent tied to the server and account ID, sync status and remembered button states. The latter include up to 500 channel handles and video IDs where the state differs from the default.
- **Sent to signed-in servers** — channel handles, playlist IDs and video IDs to check their status, including pending requests and queued downloads. Only the server you select receives the action you choose.
- **YouTube cookies** go to the chosen server only with your explicit permission to send them or enable sync. Signing in alone never starts a transfer.
- **Browser session** — Firefox uses the current session in the default container. On supporting servers, each change uses a single-use proof valid for 30 seconds, bound to the session, account, extension origin and operation. No tab opens. Only an older server with a valid account response lacking this capability uses a temporary inactive tab showing its icon. A failed request never triggers a fallback or automatic retry of that action. The extension saves neither the proof nor the session or CSRF cookie.

Firefox lists authentication information, browsing activity and website content as data the extension handles. Use HTTPS. On plain HTTP, session data and any cookies you transfer travel unencrypted.

## Support

The settings page links to the project's issue tracker under **Report an issue**.

## Development

You need Node.js with npm and Python 3. Run the same checks as the release workflow:

```sh
npm ci
npm run lint
node scripts/test_extension.cjs
node scripts/test_popup.cjs
node scripts/test_cookie_sync.cjs
python3 scripts/test_cookie.py
python3 scripts/test_release.py
```

Run `python3 scripts/release.py` to build `dist/mediatheka-firefox-unsigned.xpi`. Use `--version YYYY.M.D.N` to reproduce a specific release before Mozilla signing.

To try a change, open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on** and select the unsigned package. A temporary add-on lasts until Firefox restarts. Use a separate Firefox profile when the signed extension is already installed, because both use the same ID.

`scripts/icons.sh` renders the PNG icons from `extension/images/archivar.svg` and needs ImageMagick 7 with SVG support.

## Licence and attribution

Licensed under GPL-3.0; see [LICENSE](LICENSE). The bundled Roboto fonts are licensed under the SIL Open Font License 1.1; see [extension/fonts/OFL.txt](extension/fonts/OFL.txt).

Mediatheka for Firefox is derived from [TubeArchivist Companion](https://github.com/tubearchivist/browser-extension/) by bbilly1 and contributors.
