import Foundation
// Usage: switch <user|loginwindow> [uid]
let h = dlopen("/System/Library/PrivateFrameworks/login.framework/login", RTLD_NOW)
for n in ["SACSwitchToUser", "SACSwitchToLoginWindow", "SACLockScreenImmediate", "SACSwitchToUserID"] { print(n, dlsym(h, n) != nil) }
let a = CommandLine.arguments
if a[1] == "user", let s = dlsym(h, "SACSwitchToUser") { typealias F = @convention(c) (UInt32) -> Int32; print("result", unsafeBitCast(s, to: F.self)(UInt32(a[2])!)) }
if a[1] == "loginwindow", let s = dlsym(h, "SACSwitchToLoginWindow") { typealias F = @convention(c) () -> Int32; print("result", unsafeBitCast(s, to: F.self)()) }
