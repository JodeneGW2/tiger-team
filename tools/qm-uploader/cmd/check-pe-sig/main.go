// Check-pe-sig checks for Authenticode SignedData in Windows executables.
package main

import (
	"debug/pe"
	"encoding/asn1"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
)

var (
	pkcsSignedData  = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 7, 2}
	spcIndirectData = asn1.ObjectIdentifier{1, 3, 6, 1, 4, 1, 311, 2, 1, 4}
)

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "Usage: check-pe-sig WINDOWS_EXE [WINDOWS_EXE ...]")
		os.Exit(2)
	}
	for _, path := range os.Args[1:] {
		if err := check(path); err != nil {
			fmt.Fprintf(os.Stderr, "Signature verification failed for %s: %v\n", path, err)
			os.Exit(1)
		}
	}
}

func check(path string) error {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()

	image, err := pe.NewFile(file)
	if err != nil {
		return err
	}
	const security = pe.IMAGE_DIRECTORY_ENTRY_SECURITY
	var directory pe.DataDirectory
	var endOfImage int64
	switch header := image.OptionalHeader.(type) {
	case *pe.OptionalHeader32:
		directory = header.DataDirectory[security]
		endOfImage = int64(header.SizeOfHeaders)
	case *pe.OptionalHeader64:
		directory = header.DataDirectory[security]
		endOfImage = int64(header.SizeOfHeaders)
	default:
		return errors.New("missing PE optional header")
	}
	for _, section := range image.Sections {
		if section.Size != 0 {
			endOfImage = max(endOfImage, int64(section.Offset)+int64(section.Size))
		}
	}
	info, err := file.Stat()
	if err != nil {
		return err
	}
	// The Security Directory uses a file offset. The table starts on an 8-byte boundary.
	offset, size := int64(directory.VirtualAddress), int64(directory.Size)
	if offset == 0 || offset%8 != 0 || offset < endOfImage || size < 8 || offset+size > info.Size() {
		return errors.New("missing or invalid PE Security Directory")
	}
	var header [8]byte
	if _, err := file.ReadAt(header[:], offset); err != nil {
		return err
	}
	length := int64(binary.LittleEndian.Uint32(header[:4]))
	const revision2, pkcsSignedDataType = 0x0200, 0x0002
	if length <= 8 || (length+7)&^7 > size ||
		binary.LittleEndian.Uint16(header[4:6]) != revision2 ||
		binary.LittleEndian.Uint16(header[6:8]) != pkcsSignedDataType {
		return errors.New("invalid WIN_CERTIFICATE header")
	}
	data := make([]byte, length-8)
	if _, err := file.ReadAt(data, offset+8); err != nil {
		return err
	}
	return checkSignedData(data)
}

func checkSignedData(data []byte) error {
	var content struct {
		Type asn1.ObjectIdentifier
		Data asn1.RawValue
	}
	padding, err := asn1.Unmarshal(data, &content)
	if err != nil || !content.Type.Equal(pkcsSignedData) ||
		content.Data.Class != asn1.ClassContextSpecific || content.Data.Tag != 0 || !content.Data.IsCompound {
		return errors.New("invalid PKCS#7 ContentInfo")
	}
	for _, b := range padding {
		if b != 0 || len(padding) > 7 {
			return errors.New("invalid PKCS#7 padding")
		}
	}
	var signed struct {
		Version      int
		Digests      asn1.RawValue
		Content      struct{ Type asn1.ObjectIdentifier }
		Certificates asn1.RawValue `asn1:"optional,tag:0"`
		CRLs         asn1.RawValue `asn1:"optional,tag:1"`
		Signers      asn1.RawValue
	}
	rest, err := asn1.Unmarshal(content.Data.Bytes, &signed)
	if err != nil || len(rest) != 0 || !signed.Content.Type.Equal(spcIndirectData) ||
		signed.Signers.Class != asn1.ClassUniversal || signed.Signers.Tag != asn1.TagSet ||
		!signed.Signers.IsCompound || len(signed.Signers.Bytes) == 0 {
		return errors.New("invalid Authenticode SignedData")
	}
	return nil
}
