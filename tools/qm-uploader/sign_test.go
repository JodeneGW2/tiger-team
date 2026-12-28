package main

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestWindowsSigning(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("signing uses Linux tools")
	}
	for _, name := range []string{
		"REQUIRE_WINDOWS_SIGNING", "AZURE_SIGNING_ENDPOINT", "AZURE_SIGNING_ACCOUNT", "AZURE_SIGNING_PROFILE",
		"AZURE_CLIENT_ID", "AZURE_TENANT_ID", "AZURE_CLIENT_SECRET",
		"WINDOWS_SIGN_PFX_BASE64", "WINDOWS_SIGN_PASSWORD", "WINDOWS_SIGN_CA_FILE",
	} {
		t.Setenv(name, "")
	}

	t.Run("no configuration", func(t *testing.T) {
		output, err := sign(t)
		if err != nil || !strings.Contains(output, "The Windows binaries are unsigned.") {
			t.Fatalf("optional unsigned build: %v\n%s", err, output)
		}
		t.Setenv("REQUIRE_WINDOWS_SIGNING", "1")
		output, err = sign(t)
		if err == nil || !strings.Contains(output, "Windows signing is required.") {
			t.Fatalf("required unsigned build: %v\n%s", err, output)
		}
	})

	t.Run("partial configuration", func(t *testing.T) {
		t.Setenv("AZURE_SIGNING_ACCOUNT", "synthetic")
		output, err := sign(t)
		if err == nil || !strings.Contains(output, "Azure signing configuration is incomplete.") {
			t.Fatalf("partial Azure setup: %v\n%s", err, output)
		}

		t.Setenv("AZURE_SIGNING_ACCOUNT", "")
		t.Setenv("WINDOWS_SIGN_PASSWORD", "synthetic")
		output, err = sign(t)
		if err == nil || !strings.Contains(output, "PFX signing configuration is incomplete.") {
			t.Fatalf("partial PFX setup: %v\n%s", err, output)
		}
	})

	t.Run("PFX requires verification before replacing the file", func(t *testing.T) {
		t.Setenv("WINDOWS_SIGN_PFX_BASE64", "c3ludGhldGlj")
		t.Setenv("WINDOWS_SIGN_PASSWORD", "synthetic")
		ca := testCAFile(t)
		t.Setenv("WINDOWS_SIGN_CA_FILE", ca)
		t.Setenv("EXPECTED_CA_FILE", ca)
		useTestSigner(t, "osslsigncode", `
case "$1" in
    sign)
        [ "$2" = -pkcs12 ] && [ "$(stat -c %a "$3")" = 600 ] &&
        [ "$(cat "$3")" = synthetic ] && [ "$4" = -readpass ] &&
        [ "$(cat "$5")" = synthetic ] && [ "$6" = -h ] && [ "$7" = sha256 ] &&
        [ "$8" = -ts ] && [ "$9" = http://timestamp.digicert.com ] || exit 1
        printf 'PFX signature' > "${13}"
        ;;
    verify)
        shift
        if [ -n "$EXPECTED_CA_FILE" ]; then
            [ "$1" = -CAfile ] && [ "$2" = "$EXPECTED_CA_FILE" ] || exit 1
            shift 2
        fi
        [ -z "${FAIL_VERIFY:-}" ] && [ "$1" = -in ] && [ "$(cat "$2")" = 'PFX signature' ]
        ;;
esac
`)
		file := testExecutable(t)
		t.Setenv("FAIL_VERIFY", "1")
		output, err := sign(t, file)
		if err == nil || !strings.Contains(output, "Signature verification failed") {
			t.Fatalf("failed PFX verification: %v\n%s", err, output)
		}
		checkExecutableBytes(t, file, []byte("unsigned"))

		t.Setenv("FAIL_VERIFY", "")
		output, err = sign(t, file)
		if err != nil || !strings.Contains(output, "with pfx.") {
			t.Fatalf("PFX signing: %v\n%s", err, output)
		}
		checkExecutableBytes(t, file, []byte("PFX signature"))

		t.Setenv("WINDOWS_SIGN_CA_FILE", "")
		t.Setenv("EXPECTED_CA_FILE", "")
		if _, err := os.Stat("/etc/ssl/certs/ca-certificates.crt"); err == nil {
			t.Setenv("EXPECTED_CA_FILE", "/etc/ssl/certs/ca-certificates.crt")
		}
		output, err = sign(t, file)
		if err != nil {
			t.Fatalf("PFX signing with the default CA file: %v\n%s", err, output)
		}
	})

	t.Run("Azure takes priority and verifies both signed files", func(t *testing.T) {
		t.Setenv("AZURE_SIGNING_ENDPOINT", "eus.codesigning.azure.net")
		t.Setenv("AZURE_SIGNING_ACCOUNT", "synthetic")
		t.Setenv("AZURE_SIGNING_PROFILE", "profile")
		t.Setenv("AZURE_CLIENT_ID", "synthetic")
		t.Setenv("AZURE_TENANT_ID", "synthetic")
		t.Setenv("AZURE_CLIENT_SECRET", "synthetic")
		t.Setenv("WINDOWS_SIGN_PFX_BASE64", "c3ludGhldGlj")
		t.Setenv("WINDOWS_SIGN_PASSWORD", "synthetic")

		useTestSigner(t, "jsign", `
[ "${FAIL_SIGN:-}" != 1 ] || { printf '%s\n' "$AZURE_CLIENT_SECRET" >&2; exit 9; }
[ "${1} ${2} ${3} ${4} ${5} ${6} ${7} ${8} ${9} ${10} ${11} ${12}" = "--storetype TRUSTEDSIGNING --keystore https://eus.codesigning.azure.net --alias synthetic/profile --tsaurl http://timestamp.acs.microsoft.com --tsmode RFC3161 --alg SHA-256" ] || exit 1
shift 12
[ "$#" -eq 2 ] || exit 1
cp testdata/authenticode/signed.pe "$1"
if [ "${LEAVE_UNSIGNED:-}" != 1 ]; then
    cp testdata/authenticode/signed.pe "$2"
fi
`)
		// The Azure check uses the PE helper unless a CA file is set.
		ca := testCAFile(t)
		t.Setenv("EXPECTED_CA_FILE", ca)
		useTestSigner(t, "osslsigncode", `
[ "$#" -eq 5 ] && [ "$1" = verify ] && [ "$2" = -CAfile ] &&
[ "$3" = "$EXPECTED_CA_FILE" ] && [ "$4" = -in ] && [ "${FAIL_VERIFY:-}" != 1 ] &&
cmp -s "$5" testdata/authenticode/signed.pe
`)
		dir := t.TempDir()
		first := filepath.Join(dir, "installer.exe")
		second := filepath.Join(dir, "uploader.exe")
		unsigned := readFixture(t, "unsigned.pe")
		signed := readFixture(t, "signed.pe")
		for _, file := range []string{first, second} {
			if err := os.WriteFile(file, unsigned, 0o600); err != nil {
				t.Fatal(err)
			}
		}

		t.Setenv("FAIL_SIGN", "1")
		output, err := sign(t, first, second)
		if err == nil || !strings.Contains(output, "Azure signing failed") || strings.Contains(output, "synthetic") {
			t.Fatalf("Azure signing failure: %v\n%s", err, output)
		}
		t.Setenv("FAIL_SIGN", "")

		t.Setenv("LEAVE_UNSIGNED", "1")
		output, err = sign(t, first, second)
		if err == nil || !strings.Contains(output, "Signature verification failed") ||
			!strings.Contains(output, "uploader.exe") {
			t.Fatalf("Azure unsigned PE: %v\n%s", err, output)
		}
		checkExecutableBytes(t, first, unsigned)
		checkExecutableBytes(t, second, unsigned)
		t.Setenv("LEAVE_UNSIGNED", "")

		output, err = sign(t, first, second)
		if err != nil || !strings.Contains(output, "with azure.") {
			t.Fatalf("Azure signing: %v\n%s", err, output)
		}
		checkExecutableBytes(t, first, signed)
		checkExecutableBytes(t, second, signed)

		t.Setenv("WINDOWS_SIGN_CA_FILE", ca)
		t.Setenv("FAIL_VERIFY", "1")
		output, err = sign(t, first, second)
		if err == nil || !strings.Contains(output, "Signature verification failed") {
			t.Fatalf("Azure certificate chain failure: %v\n%s", err, output)
		}
		t.Setenv("FAIL_VERIFY", "")
		if output, err = sign(t, first, second); err != nil {
			t.Fatalf("Azure signing with CA file: %v\n%s", err, output)
		}

		t.Setenv("AZURE_SIGNING_ENDPOINT", "http://eus.codesigning.azure.net")
		output, err = sign(t, first, second)
		if err == nil || !strings.Contains(output, "Use the Azure signing HTTPS endpoint.") {
			t.Fatalf("invalid Azure endpoint: %v\n%s", err, output)
		}
		checkExecutableBytes(t, first, signed)
		checkExecutableBytes(t, second, signed)
	})
}

func testCAFile(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "ca bundle.pem")
	if err := os.WriteFile(path, []byte("synthetic CA bundle"), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func readFixture(t *testing.T, name string) []byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", "authenticode", name))
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func checkExecutableBytes(t *testing.T, path string, want []byte) {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(data, want) {
		t.Fatalf("unexpected contents of %s: %v", path, err)
	}
}

func sign(t *testing.T, args ...string) (string, error) {
	t.Helper()
	if len(args) == 0 {
		args = []string{testExecutable(t)}
	}
	data, err := exec.Command("sh", append([]string{"sign-windows.sh"}, args...)...).CombinedOutput()
	return string(data), err
}

func useTestSigner(t *testing.T, name, script string) {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, name), []byte("#!/bin/sh\nset -eu\n"+script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
}

func testExecutable(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "quartermaster.exe")
	if err := os.WriteFile(path, []byte("unsigned"), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}
