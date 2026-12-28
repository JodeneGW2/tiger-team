package app

import (
	"os/exec"
)

// browserCommand is the command that opens a web address in the user's default browser.
// The address is a link page of the site (the client checked it), and it is one argument,
// never part of a shell line.
func browserCommand(goos, address string) (name string, args []string) {
	switch goos {
	case "windows":
		return "rundll32", []string{"url.dll,FileProtocolHandler", address}
	case "darwin":
		return "open", []string{address}
	default:
		return "xdg-open", []string{address}
	}
}

// OpenBrowser opens the address in the default browser. It does not wait for the browser.
func OpenBrowser(goos, address string) error {
	name, args := browserCommand(goos, address)
	cmd := exec.Command(name, args...)

	if err := cmd.Start(); err != nil {
		return err
	}

	go func() { _ = cmd.Wait() }()

	return nil
}
