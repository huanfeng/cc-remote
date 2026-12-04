package server

import (
	"os"
	"os/exec"
	"strings"
	"syscall"

	"golang.org/x/sys/windows"
)

// finalPath is the path of an open file as Windows resolves it, through
// symlinks and junctions (which filepath.EvalSymlinks cannot follow).
func finalPath(f *os.File, _ string) (string, error) {
	buf := make([]uint16, windows.MAX_LONG_PATH)
	n, err := windows.GetFinalPathNameByHandle(windows.Handle(f.Fd()), &buf[0], uint32(len(buf)), 0)
	if err != nil {
		return "", err
	}
	p := windows.UTF16ToString(buf[:n])
	if rest, ok := strings.CutPrefix(p, `\\?\UNC\`); ok {
		return `\\` + rest, nil
	}
	return strings.TrimPrefix(p, `\\?\`), nil
}

// hideWindow keeps a console program the host runs from opening a window.
func hideWindow(cmd *exec.Cmd) { cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true} }

// Browsing a mapped drive would make the host connect to a network share.
func localBrowserVolume(root string) bool {
	path, err := windows.UTF16PtrFromString(root)
	if err != nil {
		return false
	}
	switch windows.GetDriveType(path) {
	case windows.DRIVE_FIXED, windows.DRIVE_REMOVABLE, windows.DRIVE_CDROM, windows.DRIVE_RAMDISK:
		return true
	default:
		return false
	}
}

func hostBrowserRoots() []string {
	drives, err := windows.GetLogicalDrives()
	if err != nil {
		return nil
	}
	var roots []string
	for i := range 26 {
		if drives&(1<<i) != 0 {
			drive := string(rune('A' + i))
			if localBrowserVolume(drive + `:\`) {
				roots = append(roots, drive+":/")
			}
		}
	}
	return roots
}
