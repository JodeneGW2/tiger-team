// Package winlnk writes Windows Shell Link files for executable shortcuts.
package winlnk

import (
	"encoding/binary"
	"errors"
	"math"
	"strings"
	"unicode/utf16"
)

type ShowCommand uint32

const (
	ShowNormal        ShowCommand = 1
	ShowMinNoActivate ShowCommand = 7
)

type Spec struct {
	Target       string
	Description  string
	RelativePath string
	Arguments    string
	Show         ShowCommand
}

const (
	headerSize      = 76
	hasLinkInfo     = 1 << 1
	hasName         = 1 << 2
	hasRelativePath = 1 << 3
	hasWorkingDir   = 1 << 4
	hasArguments    = 1 << 5
	isUnicode       = 1 << 7
)

var order = binary.LittleEndian

// MarshalBinary encodes ShellLinkHeader, LinkInfo, Unicode StringData, and the
// terminal ExtraData block in the order specified by MS-SHLLINK.
func (l Spec) MarshalBinary() ([]byte, error) {
	target := strings.ReplaceAll(l.Target, "/", "\\")
	info, err := linkInfo(target)
	if err != nil {
		return nil, err
	}
	if l.Show != ShowNormal && l.Show != ShowMinNoActivate {
		return nil, errors.New("invalid shortcut show command")
	}

	dir := target[:strings.LastIndexByte(target, '\\')]
	if len(dir) == 2 {
		dir += "\\"
	}
	flags := uint32(hasLinkInfo | isUnicode)
	var stringsData []byte
	for _, field := range []struct {
		flag uint32
		text string
	}{
		{hasName, l.Description},
		{hasRelativePath, l.RelativePath},
		{hasWorkingDir, dir},
		{hasArguments, l.Arguments},
	} {
		if field.text == "" {
			continue
		}
		encoded := utf16.Encode([]rune(field.text))
		if len(encoded) > math.MaxUint16 || strings.ContainsRune(field.text, 0) {
			return nil, errors.New("invalid shortcut string")
		}
		flags |= field.flag
		stringsData = order.AppendUint16(stringsData, uint16(len(encoded)))
		stringsData = appendUTF16(stringsData, encoded)
	}

	out := make([]byte, headerSize, headerSize+len(info)+len(stringsData)+4)
	order.PutUint32(out, headerSize)
	copy(out[4:], []byte{0x01, 0x14, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46})
	order.PutUint32(out[20:], flags)
	order.PutUint32(out[24:], 0x80) // FILE_ATTRIBUTE_NORMAL
	order.PutUint32(out[60:], uint32(l.Show))
	out = append(out, info...)
	out = append(out, stringsData...)
	return order.AppendUint32(out, 0), nil
}

func linkInfo(target string) ([]byte, error) {
	const infoHeader = 36
	if strings.ContainsRune(target, 0) {
		return nil, errors.New("shortcut target contains a null character")
	}
	info := make([]byte, infoHeader)
	order.PutUint32(info[4:], infoHeader)
	var suffix string
	switch {
	case strings.HasPrefix(target, `\\`):
		server, rest, ok := strings.Cut(target[2:], `\`)
		share, subpath, hasFile := strings.Cut(rest, `\`)
		if !ok || !hasFile || server == "" || share == "" || subpath == "" {
			return nil, errors.New("shortcut target must be a file on a Windows share")
		}
		order.PutUint32(info[8:], 2) // CommonNetworkRelativeLinkAndPathSuffix
		order.PutUint32(info[20:], infoHeader)
		info = append(info, networkLink(`\\`+server+`\`+share)...)
		suffix = `\` + subpath
	case len(target) > 3 && isDriveLetter(target[0]) && target[1:3] == `:\`:
		order.PutUint32(info[8:], 1) // VolumeIDAndLocalBasePath
		order.PutUint32(info[12:], infoHeader)
		info = order.AppendUint32(info, 17) // VolumeIDSize
		info = order.AppendUint32(info, 0)  // DRIVE_UNKNOWN
		info = order.AppendUint32(info, 0)  // DriveSerialNumber
		info = order.AppendUint32(info, 16) // VolumeLabelOffset
		info = append(info, 0)              // VolumeLabel
		order.PutUint32(info[16:], uint32(len(info)))
		info = appendANSI(info, target)
	default:
		return nil, errors.New("shortcut target must be an absolute Windows path")
	}
	order.PutUint32(info[24:], uint32(len(info)))
	info = appendANSI(info, suffix)
	info = padUTF16(info)
	if suffix == "" {
		order.PutUint32(info[28:], uint32(len(info)))
		info = appendUTF16Z(info, target)
	}
	order.PutUint32(info[32:], uint32(len(info)))
	info = appendUTF16Z(info, suffix)
	order.PutUint32(info, uint32(len(info)))
	return info, nil
}

func networkLink(share string) []byte {
	const headerSize = 28
	link := make([]byte, headerSize)
	order.PutUint32(link[4:], 2) // ValidNetType
	order.PutUint32(link[8:], headerSize)
	order.PutUint32(link[16:], 0x00020000) // WNNC_NET_LANMAN
	link = padUTF16(appendANSI(link, share))
	order.PutUint32(link[20:], uint32(len(link)))
	link = appendUTF16Z(link, share)
	order.PutUint32(link, uint32(len(link)))
	return link
}

func isDriveLetter(ch byte) bool {
	ch |= 0x20
	return ch >= 'a' && ch <= 'z'
}

func appendANSI(out []byte, value string) []byte {
	for _, char := range value {
		if char > 127 {
			char = '?'
		}
		out = append(out, byte(char))
	}
	return append(out, 0)
}

func appendUTF16(out []byte, value []uint16) []byte {
	for _, word := range value {
		out = order.AppendUint16(out, word)
	}
	return out
}

func appendUTF16Z(out []byte, value string) []byte {
	return order.AppendUint16(appendUTF16(out, utf16.Encode([]rune(value))), 0)
}

func padUTF16(out []byte) []byte {
	if len(out)%2 != 0 {
		out = append(out, 0)
	}
	return out
}
