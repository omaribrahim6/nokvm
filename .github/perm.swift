import AppKit
import AVFoundation
import Contacts
import CoreGraphics
import CoreLocation
import EventKit
import Photos
import UserNotifications
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let w = NSWindow(contentRect: NSRect(x: 40, y: 40, width: 300, height: 120), styleMask: [.titled], backing: .buffered, defer: false)
w.title = "PermApp"
w.makeKeyAndOrderFront(nil)
app.activate(ignoringOtherApps: true)
func note(_ s: String) { let p = "/tmp/perm.log"; if !FileManager.default.fileExists(atPath: p) { FileManager.default.createFile(atPath: p, contents: nil) }; let h = FileHandle(forWritingAtPath: p)!; h.seekToEndOfFile(); h.write((s + "\n").data(using: .utf8)!) }
let loc = CLLocationManager()
for what in ((try? String(contentsOfFile: "/tmp/ask", encoding: .utf8)) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).split(separator: ",").map(String.init) { DispatchQueue.global().async {
  switch what {
  case "contacts": CNContactStore().requestAccess(for: .contacts) { ok, _ in note("\(what)=\(ok)") }
  case "calendar": EKEventStore().requestFullAccessToEvents { ok, _ in note("\(what)=\(ok)") }
  case "reminders": EKEventStore().requestFullAccessToReminders { ok, _ in note("\(what)=\(ok)") }
  case "mic": AVCaptureDevice.requestAccess(for: .audio) { ok in note("\(what)=\(ok)") }
  case "camera": AVCaptureDevice.requestAccess(for: .video) { ok in note("\(what)=\(ok)") }
  case "photos": PHPhotoLibrary.requestAuthorization(for: .readWrite) { s in note("\(what)=\(s.rawValue)") }
  case "desktop": let r = try? FileManager.default.contentsOfDirectory(atPath: NSHomeDirectory() + "/Desktop"); note("\(what)=\(r != nil)")
  case "automation": var e: NSDictionary?; NSAppleScript(source: "tell application \"Finder\" to get name of home")?.executeAndReturnError(&e); note("\(what)=\(e == nil)")
  case "screen": note("\(what)=\(CGRequestScreenCaptureAccess())")
  case "accessibility": note("\(what)=\(AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary))")
  case "location": DispatchQueue.main.async { loc.requestWhenInUseAuthorization() }
  case "notifications": UNUserNotificationCenter.current().requestAuthorization(options: [.alert]) { ok, _ in note("\(what)=\(ok)") }
  default: note("none")
  }
} }
app.run()
