package server

import "syscall"

// A parent that started with Ctrl+C ignored (for example an agent harness or
// CI runner) passes that flag to every child, including the pseudo-console
// shells these tests drive. Clear it so Ctrl+C reaches foreground programs.
func init() {
	_, _, _ = syscall.NewLazyDLL("kernel32.dll").NewProc("SetConsoleCtrlHandler").Call(0, 0)
}
