//go:build !windows

package asr

import "os/exec"

func configureProcess(*exec.Cmd) {}
