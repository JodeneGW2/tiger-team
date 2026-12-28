# Windows code signing

The production build can sign the Tiger Team installer and uploader for
Windows. It signs both files before it calculates `SHA256SUMS` and before
the addon build writes the download manifest. The signature includes a
timestamp, so Windows can verify when the publisher signed the file.

The check job and pull requests build unsigned files. Pushes to `main` that
pass the release checks use the production signing settings.

## Azure Artifact Signing

Azure Artifact Signing, formerly Trusted Signing, is the recommended option.
Create an account and complete identity validation in Azure. Create a **Public
Trust** certificate profile. Create a Microsoft Entra application with a
client secret. Assign its service principal the **Artifact Signing Certificate
Profile Signer** role for the certificate profile.

In the GitHub repository, open **Settings → Secrets and variables → Actions**.
Add these repository variables under **Variables**.

| Variable | Value |
| --- | --- |
| `AZURE_SIGNING_ENDPOINT` | The account's regional HTTPS endpoint, for example `https://eus.codesigning.azure.net` |
| `AZURE_SIGNING_ACCOUNT` | The Artifact Signing account name |
| `AZURE_SIGNING_PROFILE` | The Public Trust certificate profile name |

Add these repository secrets under **Secrets**.

| Secret | Value |
| --- | --- |
| `AZURE_CLIENT_ID` | The Entra application (client) ID |
| `AZURE_TENANT_ID` | The Entra directory (tenant) ID |
| `AZURE_CLIENT_SECRET` | The client secret value |

The deploy job installs Jsign and requests an RFC 3161 timestamp from
Microsoft. The build checks the PE Security Directory and the PKCS#7
Authenticode signature structure in both executables. For certificate chain
and digest verification, set `WINDOWS_SIGN_CA_FILE` to a PEM bundle that
includes the Microsoft Identity Verification Root Certificate Authority 2020.
The build then also runs `osslsigncode verify` with that bundle.
[Azure signing setup](https://learn.microsoft.com/en-us/azure/artifact-signing/how-to-signing-integrations)

## PKCS#12 certificate

Use a `.pfx` file from a certificate issuer that permits PKCS#12 export for
code signing. Include the intermediate certificates. Encode the file in
base64 and paste the result directly into the GitHub repository secret
`WINDOWS_SIGN_PFX_BASE64`. Put its password in the repository secret
`WINDOWS_SIGN_PASSWORD`. Use a password with no line breaks.

The deploy job signs with `osslsigncode` and a DigiCert timestamp, and verifies both signatures. To supply a different
PEM bundle than the system one, set `WINDOWS_SIGN_CA_FILE`.

## Signing policy

Set the repository variable `REQUIRE_WINDOWS_SIGNING` to `1` to require
signing on each production build. Leave it unset or set it to `0` to permit
an unsigned build when all signing settings are empty. A partial setup,
signing error, or verification error stops the build. If both methods are
fully configured, the build uses Azure.

For CI, set `WINDOWS_SIGN_CA_FILE` as a repository variable. Use an absolute
path on the runner or a path relative to the repository root. For a local
build, use an absolute path. The file must be available when the build starts.

The Jsign version and SHA-256 checksum, and the `osslsigncode` APT version, are pinned in `.github/workflows/deploy.yml`.

## Report a Windows Defender false positive

If Defender still blocks a release, submit the exact blocked file to
Microsoft for review. Include the detection name and the release download
URL. Members can use **Download the addon ZIP** on the signed-in addon page
while Microsoft reviews the file.
[Microsoft Security Intelligence file submission](https://www.microsoft.com/en-us/wdsi/filesubmission)
