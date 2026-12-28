package winres

import (
	"bytes"
	"debug/pe"
	"encoding/xml"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestCOFFObjectContainsVersionAndManifest(t *testing.T) {
	first, err := Object("qm-installer", "0.4.1")
	if err != nil {
		t.Fatal(err)
	}
	second, err := Object("qm-installer", "0.4.1")
	if err != nil || !bytes.Equal(first, second) {
		t.Fatal("COFF bytes changed between runs")
	}
	file, err := pe.NewFile(bytes.NewReader(first))
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if file.Machine != pe.IMAGE_FILE_MACHINE_AMD64 || file.TimeDateStamp != 0 || file.OptionalHeader != nil {
		t.Fatalf("unexpected COFF header: %+v", file.FileHeader)
	}
	section := file.Section(".rsrc")
	if section == nil || len(section.Relocs) != 2 || len(file.Symbols) != 1 || file.Symbols[0].Name != ".rsrc" {
		t.Fatalf("missing resource relocations or symbol: %v", section)
	}
	for _, reloc := range section.Relocs {
		if reloc.Type != 3 || reloc.SymbolTableIndex != 0 || reloc.VirtualAddress >= section.Size {
			t.Fatalf("invalid resource relocation: %+v", reloc)
		}
	}
	checkResources(t, section, "qm-installer", "0.4.1")
}

func TestWindowsReleaseBuilds(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the release build uses a Unix shell")
	}
	versionFile, err := os.ReadFile("../../VERSION")
	if err != nil {
		t.Fatal(err)
	}
	version := strings.TrimSpace(string(versionFile))
	build := func(dir string) []byte {
		t.Helper()
		cmd := exec.Command("sh", "../../build.sh", dir)
		cmd.Env = append(os.Environ(), "REQUIRE_WINDOWS_SIGNING=0",
			"AZURE_SIGNING_ENDPOINT=", "AZURE_SIGNING_ACCOUNT=", "AZURE_SIGNING_PROFILE=",
			"AZURE_CLIENT_ID=", "AZURE_TENANT_ID=", "AZURE_CLIENT_SECRET=",
			"WINDOWS_SIGN_PFX_BASE64=", "WINDOWS_SIGN_PASSWORD=")
		if output, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("release build: %v\n%s", err, output)
		}
		checksums, err := os.ReadFile(filepath.Join(dir, "SHA256SUMS"))
		if err != nil {
			t.Fatal(err)
		}
		return checksums
	}

	first, second := t.TempDir(), t.TempDir()
	firstSHA, secondSHA := build(first), build(second)
	if !bytes.Equal(firstSHA, secondSHA) {
		t.Fatalf("release checksums differ:\n%s\n%s", firstSHA, secondSHA)
	}

	for _, program := range []string{"qm-installer", "qm-uploader"} {
		t.Run(program, func(t *testing.T) {
			path := filepath.Join(first, program+"-"+version+"-windows-amd64.exe")
			data, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			file, err := pe.NewFile(bytes.NewReader(data))
			if err != nil {
				t.Fatal(err)
			}
			defer file.Close()
			header, ok := file.OptionalHeader.(*pe.OptionalHeader64)
			if !ok || file.Machine != pe.IMAGE_FILE_MACHINE_AMD64 || len(file.Symbols) == 0 {
				t.Fatal("expected an AMD64 PE executable with symbols")
			}
			section := file.Section(".rsrc")
			directory := header.DataDirectory[pe.IMAGE_DIRECTORY_ENTRY_RESOURCE]
			if section == nil || directory.VirtualAddress != section.VirtualAddress || directory.Size != section.VirtualSize {
				t.Fatalf("invalid PE resource directory: %+v", directory)
			}
			checkResources(t, section, program, version)
			for _, forbidden := range []string{"powershell.exe", "WScript.Shell", "reg.exe"} {
				if bytes.Contains(data, []byte(forbidden)) || bytes.Contains(data, asciiUTF16Z(forbidden)) {
					t.Errorf("Windows executable contains %q", forbidden)
				}
			}
		})
	}
}

func checkResources(t *testing.T, section *pe.Section, program, version string) {
	t.Helper()
	data, err := section.Data()
	if err != nil {
		t.Fatal(err)
	}
	versionData := findResource(t, data, section.VirtualAddress, []uint32{16, 1, 0x0409})
	if len(versionData) < 92 || int(order.Uint16(versionData)) != len(versionData) || order.Uint16(versionData[2:]) != 52 ||
		!bytes.Equal(versionData[6:38], asciiUTF16Z("VS_VERSION_INFO")) || order.Uint32(versionData[40:]) != 0xfeef04bd {
		t.Fatal("invalid VS_VERSIONINFO root or fixed info")
	}
	var major, minor, patch uint32
	if _, err := fmt.Sscanf(version, "%d.%d.%d", &major, &minor, &patch); err != nil {
		t.Fatal(err)
	}
	if ms, ls := major<<16|minor, patch<<16; order.Uint32(versionData[48:]) != ms || order.Uint32(versionData[52:]) != ls ||
		order.Uint32(versionData[56:]) != ms || order.Uint32(versionData[60:]) != ls {
		t.Errorf("fixed file or product version does not match %s", version)
	}
	description := "Tiger Team Addon Installer"
	if program == "qm-uploader" {
		description = "Tiger Team Officer Uploader"
	}
	for key, want := range map[string]string{
		"CompanyName": "Tiger Team", "FileDescription": description, "FileVersion": version, "InternalName": program,
		"OriginalFilename": program + ".exe", "ProductName": "Tiger Team", "ProductVersion": version,
	} {
		at := bytes.Index(versionData, asciiUTF16Z(key))
		if at < 6 {
			t.Errorf("version entry %q is missing", key)
			continue
		}
		blockLength := int(order.Uint16(versionData[at-6:]))
		valueLength := int(order.Uint16(versionData[at-4:]))
		valueOffset := (at + len(asciiUTF16Z(key)) + 3) &^ 3
		end := at - 6 + blockLength
		if end > len(versionData) || end-valueOffset != 2*valueLength || !bytes.Equal(versionData[valueOffset:end], asciiUTF16Z(want)) {
			t.Errorf("version entry %q does not contain %q", key, want)
		}
	}

	manifest := findResource(t, data, section.VirtualAddress, []uint32{24, 1, 0x0409})
	var parsed struct {
		XMLName  xml.Name `xml:"urn:schemas-microsoft-com:asm.v1 assembly"`
		Identity struct {
			Name    string `xml:"name,attr"`
			Version string `xml:"version,attr"`
		} `xml:"assemblyIdentity"`
		ExecutionLevel struct {
			Level    string `xml:"level,attr"`
			UIAccess string `xml:"uiAccess,attr"`
		} `xml:"trustInfo>security>requestedPrivileges>requestedExecutionLevel"`
		SupportedOS []struct {
			ID string `xml:"Id,attr"`
		} `xml:"compatibility>application>supportedOS"`
	}
	if err := xml.Unmarshal(manifest, &parsed); err != nil {
		t.Fatal(err)
	}
	if parsed.Identity.Name != "TigerTeam.Quartermaster."+program || parsed.Identity.Version != version+".0" {
		t.Errorf("manifest identity = %+v", parsed.Identity)
	}
	if parsed.ExecutionLevel.Level != "asInvoker" || parsed.ExecutionLevel.UIAccess != "false" {
		t.Errorf("manifest execution level = %+v", parsed.ExecutionLevel)
	}
	if len(parsed.SupportedOS) != 4 || parsed.SupportedOS[3].ID != "{8e0f7a12-bfb3-4fe8-b9a5-48fd50a15a9a}" {
		t.Errorf("manifest supported OS list = %+v", parsed.SupportedOS)
	}
}

func findResource(t *testing.T, section []byte, rva uint32, ids []uint32) []byte {
	t.Helper()
	var offset uint32
	for i, id := range ids {
		if uint64(offset)+16 > uint64(len(section)) {
			t.Fatalf("resource directory offset out of range: %d", offset)
		}
		count := uint32(order.Uint16(section[offset+14:]))
		start := offset + 16
		if uint64(start)+uint64(count)*8 > uint64(len(section)) {
			t.Fatalf("resource directory entries out of range: %d", count)
		}
		found := false
		for j := uint32(0); j < count; j++ {
			entry := section[start+8*j:]
			if order.Uint32(entry) != id {
				continue
			}
			raw := order.Uint32(entry[4:])
			if (raw>>31 != 0) != (i < len(ids)-1) {
				t.Fatalf("unexpected resource entry type: %#x", raw)
			}
			offset = raw & 0x7fff_ffff
			found = true
			break
		}
		if !found {
			t.Fatalf("resource path %v failed at %d", ids, id)
		}
	}
	if uint64(offset)+16 > uint64(len(section)) {
		t.Fatalf("resource data entry outside section: %d", offset)
	}
	addr := order.Uint32(section[offset:])
	size := order.Uint32(section[offset+4:])
	if addr < rva || uint64(addr-rva)+uint64(size) > uint64(len(section)) {
		t.Fatalf("resource data outside section: addr %#x size %d", addr, size)
	}
	return section[addr-rva : addr-rva+size]
}

func asciiUTF16Z(value string) []byte {
	out := make([]byte, 2*(len(value)+1))
	for i, ch := range []byte(value) {
		out[2*i] = ch
	}
	return out
}
