[Setup]
AppId=Convoke.Desktop
AppName=Convoke
AppVersion={#ConvokeVersion}
AppPublisher=Convoke
DefaultDirName={userpf}\Convoke
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed={#ConvokeArchitecture}
ArchitecturesInstallIn64BitMode={#ConvokeArchitecture}
UninstallDisplayIcon={app}\Convoke.exe
OutputBaseFilename=Convoke-{#ConvokeVersion}-Windows-{#ConvokeArchName}-Setup
SetupIconFile=..\assets\convoke.ico
Compression=lzma2/fast
SolidCompression=yes
WizardStyle=modern

[Files]
Source: "{#ConvokeSource}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{userprograms}\Convoke"; Filename: "{app}\Convoke.exe"; AppUserModelID: "Convoke.Desktop"

[Run]
Filename: "{app}\Convoke.exe"; Description: "Launch Convoke"; Flags: nowait postinstall skipifsilent
