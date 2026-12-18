# Mobile authentication research

Checked 2026-12-17. The broker is implemented and tested locally
with a fake provider. Independent Google sign-in and return to Obsidian also
succeeded in a live iPhone trial. See
[the setup walkthrough](setup-cloud-run.md).

## Result

There is no verified direct Google OAuth return path for a JavaScript community
plugin inside the stock Obsidian iOS app. Creating an iOS OAuth client alone does
not solve the host-app integration requirement. The new mobile path requires
explicit HTTPS broker configuration. See the setup walkthrough for trial results
and remaining validation.

Google's supported native integration uses an iOS OAuth client, the application's
bundle ID, native SDK integration and a reversed-client-ID URL scheme declared in
the app's `Info.plist`. A plugin cannot configure the distributed Obsidian app's
native project through the public plugin API. It should not impersonate ownership
of Obsidian's bundle ID. See [Google iOS integration](https://developers.google.com/identity/sign-in/ios/start-integrating)
and [OAuth client setup](https://support.google.com/googleapi/answer/6158849).

Obsidian exposes `registerObsidianProtocolHandler(action, handler)` to register an
action under `obsidian://`, with decoded query parameters. This is a plugin-level
return mechanism, not registration of a new iOS URL scheme. See the
[official public API](https://github.com/obsidianmd/obsidian-api/blob/master/obsidian.d.ts)
and [Obsidian URI help](https://obsidian.md/help/uri). The API and installed types
do not expose native Google Sign-In integration or arbitrary scheme registration.

Google's installed-app documentation requires dotted custom schemes, while
`obsidian` has no period. The current page also contains conflicting generic
custom-scheme guidance, so it must not be read as permission to use arbitrary
schemes. Google's specific iOS integration instructions remain the better basis
for a native design. PKCE and random state protect transactions but do not make an
unsupported redirect acceptable. See [installed-app OAuth](https://developers.google.com/identity/protocols/oauth2/native-app).

## Rejected shortcuts

- Reusing desktop loopback on mobile: Google blocks loopback for iOS clients and
  directs mobile implementations to supported SDKs. Desktop support remains. See
  [loopback migration](https://developers.google.com/identity/protocols/oauth2/resources/loopback-migration).
- Copying authorization codes or callback URLs manually: Google's OOB flow is
  retired. See [OOB migration](https://developers.google.com/identity/protocols/oauth2/resources/oob-migration).
- Device authorization: the permitted Drive scopes are only `drive.appdata` and
  `drive.file`, so it cannot satisfy automatic recursive folder sync requiring
  `drive`. See [device authorization allowed scopes](https://developers.google.com/identity/protocols/oauth2/limited-input-device#allowedscopes).
- Putting a Web client's secret in the plugin: Google's Web server flow assumes
  confidential server storage. A community plugin cannot provide that property.
  Direct `obsidian://` registration is also incompatible with Web redirect rules.
  See [Web server OAuth and redirect validation](https://developers.google.com/identity/protocols/oauth2/web-server).

## Selected HTTPS broker and remaining validation

The implemented user-controlled HTTPS OAuth broker uses a **Web application** client and
an exactly registered HTTPS callback, with its client secret kept only on the
server. This avoids claiming that the plugin is a native iOS application. It
introduces hosting, maintenance and a trusted intermediary with access to broad
Drive authorization. It must be presented as an architectural trade-off rather
than as a native Google iOS SDK integration.

The implementation binds each device's request to a short-lived random
transaction and independent proof, performs consent in the external browser,
validates state server-side and returns to an `obsidian://` action carrying only an
opaque single-use receipt. The plugin redeems over HTTPS using its independent
proof. OAuth codes, tokens and secrets must never be put in deep links or logs.
Refreshes still require the confidential client on the broker, even if
refresh tokens are persisted only on-device. The broker transiently processes
refresh and access tokens during exchange and refresh, so this is not an exclusively
device-local authentication design. It creates an ongoing operational dependency.
A token proxy instead would move long-lived authorization state onto
the server and would violate a strict device-local-state requirement.

The user accepted broker trust and mediated refresh and confirmed Google consent
and return to Obsidian on an iPhone. Cold-launch authentication, wrong-vault return,
transaction expiry, revocation and refresh after token expiry still need explicit
real-device trials. Local storage is device-local, with no encryption guarantee. A foreground polling completion path can remove dependence on automatic
deep-link delivery, but does not remove broker trust or hosting requirements.

An alternative native companion app would need its own iOS client, signed native
project and Google integration. It adds installation and secure handoff work and
has not been verified here. Neither alternative should be enabled by guessing a
redirect URI or weakening Google protections.
