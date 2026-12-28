// Gen-winres writes Windows resource objects into the build source directory.
package main

import (
	"fmt"
	"os"
	"path/filepath"

	"tigerteam.gg/qm-uploader/internal/winres"
)

func main() {
	if len(os.Args) != 3 {
		fmt.Fprintln(os.Stderr, "Usage: gen-winres BUILD_SOURCE_DIR VERSION")
		os.Exit(2)
	}
	if err := generate(os.Args[1], os.Args[2]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func generate(output, version string) error {
	const object = "rsrc_windows_amd64.syso"
	for _, program := range []struct{ name, dir string }{
		{"qm-uploader", "."},
		{"qm-installer", "cmd/qm-installer"},
	} {
		data, err := winres.Object(program.name, version)
		if err != nil {
			return err
		}
		file := filepath.Join(output, program.dir, object)
		if err := os.WriteFile(file, data, 0o644); err != nil {
			return err
		}
	}
	return nil
}
