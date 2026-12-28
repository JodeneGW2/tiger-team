# Authenticode fixtures

`unsigned.pe` is a minimal PE32+ image. Its entry point returns zero.
`signed.pe` is the same image signed with SHA-256 by osslsigncode 2.14.
The signing certificate is self-signed and has the subject
`CN=Quartermaster synthetic test fixture`. The fixture has no timestamp.

The tests read these files as data. They never run the executables.
