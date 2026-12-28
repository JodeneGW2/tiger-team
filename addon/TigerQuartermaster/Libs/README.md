# Vendored libraries

Source: `https://repos.wowace.com/wow/libdbicon-1-0/tags/v12.1.2/` (WoWAce SVN, repository revision 168).
The files are unchanged copies. Fetched 2026-12-07.

| Library | Upstream path in that tag | Last changed (SVN rev) | License |
|---|---|---|---|
| LibStub 1.0.2 | `LibStub/LibStub.lua` | r41 (2015-01-24) | Public Domain |
| CallbackHandler-1.0 (minor 8) | `CallbackHandler-1.0/CallbackHandler-1.0.lua` | r106 (2023-01-28) | BSD (2-clause) |
| LibDataBroker-1.1 (minor 4) | `LibDataBroker-1.1/LibDataBroker-1.1.lua` | r41 (2015-01-24) | not stated in the file; the WoWAce page says All Rights Reserved |
| LibDBIcon-1.0 (minor 57, tag v12.1.2) | `LibDBIcon-1.0/LibDBIcon-1.0.lua` | r165 (2026-10-10) | WoWAce page: Ace3 Style BSD; the upstream `.toc` says All Rights Reserved |

Change a file only by taking a newer upstream tag and recording it here.

## Shipping decision

The coordinator decided to ship these, as nearly every addon embeds them; the user asked for the library; the repository is private and the addon goes only to guild members.

## License texts

Each text below is copied exactly from the license page of the WoWAce project, fetched over HTTPS on 2026-12-07.
No library file carries a license notice inside it, except LibStub. The files stay unchanged.

### LibStub

Source: `https://www.wowace.com/project/14328/license` (page text: "Public Domain"). The file header says: "LibStub is hereby placed in the Public Domain".

```
This work is dedicated to the public domain.
```

### CallbackHandler-1.0

Source: `https://www.wowace.com/project/15049/license` ("BSD License").
The page gives the BSD text with the template fields `<YEAR>`, `<OWNER>` and `<ORGANIZATION>` not filled in. No named copyright holder was found in the page or in the file. The text is quoted as published.

```
Copyright (c) <YEAR>, <OWNER>
All rights reserved.

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:
Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.
Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.
Neither the name of the <ORGANIZATION> nor the names of its contributors may be used to endorse or promote products derived from this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

### LibDBIcon-1.0

Source: `https://www.wowace.com/project/15552/license` ("Ace3 Style BSD").
Note the fourth condition: stand alone redistribution is prohibited. This addon embeds the library and does not ship it as a stand alone version.

```
Copyright (c) 2007, Ace3 Development Team

All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

    * Redistributions of source code must retain the above copyright notice,
      this list of conditions and the following disclaimer.
    * Redistributions in binary form must reproduce the above copyright notice,
      this list of conditions and the following disclaimer in the documentation
      and/or other materials provided with the distribution.
    * Redistribution of a stand alone version is strictly prohibited without
      prior written authorization from the Lead of the Ace3 Development Team.
    * Neither the name of the Ace3 Development Team nor the names of its
      contributors may be used to endorse or promote products derived from this
      software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR
CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL,
EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO,
PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR
PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF
LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING
NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

### LibDataBroker-1.1

Source: `https://www.wowace.com/project/20113/license`. The whole page text is: "All Rights Reserved unless otherwise explicitly stated."
The file has no license notice. The GitHub repository `tekkub/libdatabroker-1-1` has no license file (its API reports none). No other license text was found, so none is copied here.
