import AppKit
let name = Bundle.main.infoDictionary!["CFBundleName"] as! String
let app = NSApplication.shared
app.setActivationPolicy(.regular)
class D: NSObject {
  let user = NSTextField(frame: NSRect(x: 20, y: 70, width: 260, height: 24))
  let pass = NSSecureTextField(frame: NSRect(x: 20, y: 30, width: 260, height: 24))
  @objc func submit() { try? "user=\(user.stringValue) pass=\(pass.stringValue)\n".write(toFile: "/tmp/\(name).out", atomically: true, encoding: .utf8) }
}
let d = D()
let w = NSWindow(contentRect: NSRect(x: 300, y: 300, width: 300, height: 120), styleMask: [.titled], backing: .buffered, defer: false)
w.title = name
w.contentView!.addSubview(d.user); w.contentView!.addSubview(d.pass)
d.pass.target = d; d.pass.action = #selector(D.submit)
w.makeKeyAndOrderFront(nil)
app.activate(ignoringOtherApps: true)
w.makeFirstResponder(CommandLine.arguments.last == "user" ? d.user : d.pass)
app.run()
