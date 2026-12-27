# Interactive terminal and project preview

The chat menu opens a native terminal sheet when the paired HTTPS workspace and desktop grant permit it. Opening the sheet checks for a session. Starting a shell is explicit. Done leaves that shell available for this chat on the same connection. End closes it. Disconnected PTYs expire after ten minutes without activity and desktop revocation closes the client’s PTYs immediately.

Input uses a local command field. Return sends the line, Tab sends the prefix for completion and the accessory keys support history, editing and interrupts. Input sequence and stream offsets stay scoped to a single PTY. A lost response requires a status refresh. Commands never retry automatically. The display is a fixed 80 by 24 monochrome VT subset with bounded scrollback. Color, alternate screen buffers and advanced full-screen application emulation remain limited. Hidden input masks the local field only. Shell echo follows the connected process.

The desktop operator chooses the allowed HTTP port. Tapping Preview opens a nonpersistent WebKit view. Each GET for a document or asset goes through the authenticated workbench to 127.0.0.1 on that port only. Navigation stays inside the preview. WebKit rules and response policy block external assets and network access. Cookies, credentials and desktop request headers never pass through. Only use trusted development sites. Each asset is limited to 2 MiB. Redirects, absolute links outside the preview origin, form submissions, WebSockets, hot reload and general TCP forwarding are unsupported. Refresh reloads the site.

## Checks

- Desktop counterpart at 4eaf547 passed four Node tests for client and workspace isolation, lost input receipts, expiry, approved port forwarding, header isolation, redirects and size limits.
- A real Windows PowerShell PTY accepted resize and input and returned the computed result. A node-pty helper printed an AttachConsole error on shutdown in the host command environment.
- Swift 6.2.3 parsed all three files. A temporary Swift executable tested carriage return, cursor movement, redraw, OSC filtering and bounded history.
- Requires the lead’s workbench routes, DesktopBridge and navigation. No Xcode or UIKit runtime is available on this Windows host. Check the software keyboard, interactive shell and development server resource loading, revocation and background transitions in Simulator and on device before distribution.
