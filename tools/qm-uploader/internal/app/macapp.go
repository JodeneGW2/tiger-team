package app

import (
	"os/exec"
	"strings"
)

// InMacApp is true when a member opened the program as a Mac app. It has no Terminal to print in then.
func InMacApp(goos, exe string) bool {
	return goos == "darwin" && strings.Contains(exe, ".app/Contents/MacOS/")
}

// MacResult is the text of the window that ends a run: the error, or the last line that the run printed. It also keeps each
// line that says what could not be done.
func MacResult(printed string, err error) string {
	if err != nil {
		return "Something went wrong: " + err.Error()
	}

	lines := strings.Split(strings.TrimSpace(printed), "\n")

	last := len(lines) - 1

	var shown []string

	for i, line := range lines {
		if i == last || strings.Contains(strings.ToLower(line), "could not") {
			shown = append(shown, line)
		}
	}

	return strings.Join(shown, "\n\n")
}

// OpenMacBrowser opens the address, and shows it in a window when no browser opens.
func OpenMacBrowser(address string) error {
	err := exec.Command("open", address).Run()

	if err != nil {
		ShowMacWindow("I could not open a browser. Open this address in any browser, then come back:\n\n" + address)
	}

	return err
}

const macWindow = `on run argv
activate
display dialog (item 1 of argv) with title "Tiger Team" buttons {"OK"} default button "OK"
end run`

// ShowMacWindow shows the text in a window and waits for the member to close it.
func ShowMacWindow(text string) {
	_ = exec.Command("osascript", "-e", macWindow, text).Run()
}
