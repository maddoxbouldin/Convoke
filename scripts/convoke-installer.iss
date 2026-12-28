[Setup]
AppId=Convoke.Desktop
AppName=Convoke
AppVersion={#ConvokeVersion}
AppPublisher=Convoke
DefaultDirName={userpf}\Convoke
DisableDirPage=no
SetupLogging=yes
CloseApplications=yes
CloseApplicationsFilter=*.exe,*.dll,*.node,*.asar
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
Source: "{#ConvokeSource}\*"; DestDir: "{app}"; Flags: ignoreversion overwritereadonly recursesubdirs createallsubdirs; Check: NeedsCopy; BeforeInstall: CheckUpgrade

[Icons]
Name: "{userprograms}\Convoke"; Filename: "{app}\Convoke.exe"; AppUserModelID: "Convoke.Desktop"

[Run]
; Setup's redirection protection is inherited by programs it starts, which stops
; Convoke and its terminals from following junctions. Explorer starts it cleanly.
Filename: "{win}\explorer.exe"; Parameters: """{app}\Convoke.exe"""; Description: "Launch Convoke"; Flags: nowait postinstall skipifsilent

[Code]
var
  Unchanged, Replacing: TStringList;
  CheckedUpgrade: Boolean;

function OpenForReplacement(Name: String; Access, Sharing, Security, Creation,
  Attributes, Template: LongWord): Integer;
  external 'CreateFileW@kernel32.dll stdcall';
function CloseProbe(Handle: Integer): Boolean;
  external 'CloseHandle@kernel32.dll stdcall';

procedure PlanBinary(RelativePath, ExpectedHash: String);
var
  Target: String;
begin
  Target := AddBackslash(ExpandConstant('{app}')) + RelativePath;
  if not FileExists(Target) then Exit;
  try
    if CompareText(GetSHA256OfFile(Target), ExpectedHash) = 0 then begin
      Unchanged.Add(Target);
      Exit;
    end;
  except
    Log('Cannot read existing binary yet: ' + Target);
  end;
  Replacing.Add(Target);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Folder, Probe: String;
  Handle: Integer;
begin
  Result := '';
  CheckedUpgrade := False;
  if Unchanged = nil then begin
    Unchanged := TStringList.Create;
    Replacing := TStringList.Create;
  end;
  Unchanged.Clear;
  Replacing.Clear;
  Folder := ExpandConstant('{app}');
  while not DirExists(Folder) do begin
    if ExtractFileDir(Folder) = Folder then Exit;
    Folder := ExtractFileDir(Folder);
  end;
  { A new, temporary file deleted on close. Never open an existing path. }
  Probe := AddBackslash(Folder) + 'convoke-write-' + IntToStr(Random(1000000000)) + '.tmp';
  Handle := OpenForReplacement(Probe, $40010000, 0, 0, 1, $04000100, 0);
  if Handle = -1 then begin
    Log(Format('Folder write check failed: %s (%d)', [Folder, DLLGetLastError]));
    Result := 'Windows blocked changes to ' + Folder + '. Go back and choose a writable folder such as ' +
      ExpandConstant('{localappdata}\Programs\Convoke') + '.';
    Exit;
  end;
  CloseProbe(Handle);
  #include ConvokeManifest
end;

function NeedsCopy: Boolean;
begin
  Result := True;
  if Unchanged <> nil then Result := Unchanged.IndexOf(ExpandConstant(CurrentFilename)) < 0;
end;

{ BeforeInstall runs after Windows Restart Manager, before the first file
  is copied. Probe without truncating, renaming or deleting the old files. }
procedure CheckUpgrade;
var
  I, Attempt, Handle, Code: Integer;
  Target, PreviousStatus: String;
begin
  if CheckedUpgrade then Exit;
  CheckedUpgrade := True;
  PreviousStatus := WizardForm.StatusLabel.Caption;
  for I := 0 to Replacing.Count - 1 do begin
    Target := Replacing[I];
    Attempt := 0;
    while FileExists(Target) do begin
      { DELETE, share read/write/delete, OPEN_EXISTING }
      Handle := OpenForReplacement(Target, $10000, 7, 0, 3, 0, 0);
      if Handle <> -1 then begin
        CloseProbe(Handle);
        Break;
      end;
      Code := DLLGetLastError;
      if Attempt = 0 then begin
        Log(Format('Waiting for replacement access: %s (%d)', [Target, Code]));
        WizardForm.StatusLabel.Caption := 'Waiting for Windows to release ' + ExtractFileName(Target) + '...';
      end;
      if Attempt >= 60 then begin
        if SuppressibleMsgBox(Format('Windows blocked the update of %s (error %d).'#13#10#13#10, [Target, Code]) +
          'Close any app using this file and retry. If Convoke is already closed, check folder permissions or restart Windows and run Setup again.',
          mbError, MB_RETRYCANCEL, IDCANCEL) <> IDRETRY then Abort;
        Attempt := 0;
      end;
      Sleep(250);
      Attempt := Attempt + 1;
    end;
  end;
  WizardForm.StatusLabel.Caption := PreviousStatus;
end;
