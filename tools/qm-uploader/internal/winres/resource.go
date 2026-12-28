// Package winres encodes PE resources in a COFF object that Go can link.
package winres

import (
	"debug/pe"
	"encoding/binary"
	"fmt"
	"strconv"
	"strings"
	"unicode/utf16"
)

var order = binary.LittleEndian

// Object writes the Windows file properties and application manifest for a program.
func Object(program, version string) ([]byte, error) {
	var description string
	switch program {
	case "qm-installer":
		description = "Tiger Team Addon Installer"
	case "qm-uploader":
		description = "Tiger Team Officer Uploader"
	default:
		return nil, fmt.Errorf("unknown Windows program %q", program)
	}

	parts := strings.Split(version, ".")
	var numbers [3]uint32
	if len(parts) != len(numbers) {
		return nil, fmt.Errorf("invalid Windows file version %q", version)
	}
	for i, part := range parts {
		n, err := strconv.ParseUint(part, 10, 16)
		if err != nil || strconv.FormatUint(n, 10) != part {
			return nil, fmt.Errorf("invalid Windows file version %q", version)
		}
		numbers[i] = uint32(n)
	}

	versionMS := numbers[0]<<16 | numbers[1]
	versionLS := numbers[2] << 16
	versionInfo := versionResource(program, description, version, versionMS, versionLS)
	manifest := []byte(fmt.Sprintf(applicationManifest, program, version))
	section, relocations := resourceSection([]resource{
		{id: 16, data: versionInfo},               // RT_VERSION
		{id: 24, data: manifest, codePage: 65001}, // RT_MANIFEST
	})
	return coffObject(section, relocations), nil
}

type resource struct {
	id       uint32
	data     []byte
	codePage uint32
}

func resourceSection(resources []resource) ([]byte, []uint32) {
	const (
		directoryHeader = 16
		entrySize       = 8
		dataEntrySize   = 16
		subdirectory    = uint32(1 << 31)
	)
	rootSize := directoryHeader + entrySize*len(resources)
	branchSize := 2*(directoryHeader+entrySize) + dataEntrySize
	section := make([]byte, rootSize+len(resources)*branchSize)
	order.PutUint16(section[14:], uint16(len(resources)))
	relocations := make([]uint32, 0, len(resources))

	for i, res := range resources {
		typeEntry := rootSize + i*branchSize
		nameEntry := typeEntry + directoryHeader + entrySize
		dataEntry := nameEntry + directoryHeader + entrySize
		rootEntry := directoryHeader + entrySize*i

		order.PutUint32(section[rootEntry:], res.id)
		order.PutUint32(section[rootEntry+4:], subdirectory|uint32(typeEntry))
		order.PutUint16(section[typeEntry+14:], 1)
		order.PutUint32(section[typeEntry+16:], 1)
		order.PutUint32(section[typeEntry+20:], subdirectory|uint32(nameEntry))
		order.PutUint16(section[nameEntry+14:], 1)
		order.PutUint32(section[nameEntry+16:], 0x0409) // English (United States)
		order.PutUint32(section[nameEntry+20:], uint32(dataEntry))
		order.PutUint32(section[dataEntry:], uint32(len(section)))
		order.PutUint32(section[dataEntry+4:], uint32(len(res.data)))
		order.PutUint32(section[dataEntry+8:], res.codePage)
		relocations = append(relocations, uint32(dataEntry))
		section = align4(append(section, res.data...))
	}
	return section, relocations
}

func coffObject(section []byte, relocations []uint32) []byte {
	const (
		fileHeaderSize    = 20
		sectionHeaderSize = 40
		relocationSize    = 10
		symbolSize        = 18
		addr32NB          = 3 // IMAGE_REL_AMD64_ADDR32NB
		staticSymbol      = 3 // IMAGE_SYM_CLASS_STATIC
	)
	rawOffset := uint32(fileHeaderSize + sectionHeaderSize)
	relocOffset := rawOffset + uint32(len(section))
	symbolOffset := relocOffset + uint32(relocationSize*len(relocations))

	out := make([]byte, rawOffset, symbolOffset+symbolSize+4)
	order.PutUint16(out, pe.IMAGE_FILE_MACHINE_AMD64)
	order.PutUint16(out[2:], 1)
	order.PutUint32(out[8:], symbolOffset)
	order.PutUint32(out[12:], 1)

	header := out[fileHeaderSize:]
	copy(header, ".rsrc")
	order.PutUint32(header[16:], uint32(len(section)))
	order.PutUint32(header[20:], rawOffset)
	order.PutUint32(header[24:], relocOffset)
	order.PutUint16(header[32:], uint16(len(relocations)))
	order.PutUint32(header[36:], pe.IMAGE_SCN_CNT_INITIALIZED_DATA|pe.IMAGE_SCN_MEM_READ)

	out = append(out, section...)
	for _, offset := range relocations {
		out = order.AppendUint32(out, offset)
		out = order.AppendUint32(out, 0) // .rsrc symbol index
		out = order.AppendUint16(out, addr32NB)
	}
	symbol := make([]byte, symbolSize)
	copy(symbol, ".rsrc")
	order.PutUint16(symbol[12:], 1)
	symbol[16] = staticSymbol
	out = append(out, symbol...)
	return order.AppendUint32(out, 4) // Empty COFF string table.
}

func versionResource(program, description, version string, ms, ls uint32) []byte {
	var fixed []byte
	for _, field := range []uint32{
		0xfeef04bd, 0x00010000, // Signature and structure version.
		ms, ls, ms, ls, // File and product versions.
		0x3f, 0, 0x00040004, 1, 0, 0, 0, // Flags, Windows NT, application type, subtype, and date.
	} {
		fixed = order.AppendUint32(fixed, field)
	}

	var stringsTable []byte
	for _, field := range [][2]string{
		{"CompanyName", "Tiger Team"},
		{"FileDescription", description},
		{"FileVersion", version},
		{"InternalName", program},
		{"OriginalFilename", program + ".exe"},
		{"ProductName", "Tiger Team"},
		{"ProductVersion", version},
	} {
		stringsTable = align4(stringsTable)
		stringsTable = append(stringsTable, versionBlock(field[0], true, utf16z(field[1]), nil)...)
	}
	table := versionBlock("040904B0", true, nil, stringsTable)
	stringInfo := versionBlock("StringFileInfo", true, nil, table)
	translation := versionBlock("Translation", false, []byte{0x09, 0x04, 0xb0, 0x04}, nil)
	varInfo := versionBlock("VarFileInfo", true, nil, translation)
	children := append(align4(stringInfo), varInfo...)
	return versionBlock("VS_VERSION_INFO", false, fixed, children)
}

func versionBlock(name string, text bool, value, children []byte) []byte {
	block := align4(append(make([]byte, 6), utf16z(name)...))
	length := len(value)
	if text {
		order.PutUint16(block[4:], 1)
		length /= 2
	}
	order.PutUint16(block[2:], uint16(length))
	block = append(block, value...)
	if len(children) > 0 {
		block = append(align4(block), children...)
	}
	order.PutUint16(block, uint16(len(block)))
	return block
}

func utf16z(value string) []byte {
	words := utf16.Encode([]rune(value))
	out := make([]byte, 0, 2*(len(words)+1))
	for _, word := range words {
		out = order.AppendUint16(out, word)
	}
	return order.AppendUint16(out, 0)
}

func align4(out []byte) []byte {
	for len(out)%4 != 0 {
		out = append(out, 0)
	}
	return out
}

const applicationManifest = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <assemblyIdentity type="win32" name="TigerTeam.Quartermaster.%s" version="%s.0" processorArchitecture="amd64"/>
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security>
      <requestedPrivileges>
        <requestedExecutionLevel level="asInvoker" uiAccess="false"/>
      </requestedPrivileges>
    </security>
  </trustInfo>
  <compatibility xmlns="urn:schemas-microsoft-com:compatibility.v1">
    <application>
      <supportedOS Id="{35138b9a-5d96-4fbd-8e2d-a2440225f93a}"/>
      <supportedOS Id="{4a2f28e3-53b9-4441-ba9c-d69d4a4a6e38}"/>
      <supportedOS Id="{1f676c76-80e1-4239-95bb-83d0f6d0da78}"/>
      <supportedOS Id="{8e0f7a12-bfb3-4fe8-b9a5-48fd50a15a9a}"/>
    </application>
  </compatibility>
</assembly>
`
