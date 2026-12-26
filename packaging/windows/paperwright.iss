; Paperwright's Windows installer (Inno Setup 7). Compiled by scripts\installer-win.ts, which passes:
;   AppVersion    the version in package.json
;   SourceFolder  the folder scripts\package-win.ts made
;   OutputFolder  where the installer goes
;
; It installs for the current user only: no administrator rights, nothing outside the user's own profile and registry.
; It is offline: nothing is downloaded, and it does not check for updates.

#define AppName "Paperwright"
#define ExeName "Paperwright.exe"
#define ProgId "Paperwright.pdf"
; A trial build may pass Pack=none: a much larger installer in a fraction of the time.
#ifndef Pack
  #define Pack "lzma2/max"
#endif

[Setup]
; Never change AppId: it is how a newer installer finds the version to replace.
AppId={{4C0B5B0E-6B3B-4B0F-9C39-2F5D7C1E8A64}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher={#AppName}
VersionInfoVersion={#AppVersion}
DefaultDirName={autopf}\{#AppName}
PrivilegesRequired=lowest
; Paperwright is 64-bit only, so Setup is too (needs Inno Setup 7).
SetupArchitecture=x64
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
DisableProgramGroupPage=yes
LicenseFile={#SourceFolder}\LICENSE.txt
SetupIconFile=paperwright.ico
UninstallDisplayIcon={app}\{#ExeName}
UninstallDisplayName={#AppName}
OutputDir={#OutputFolder}
OutputBaseFilename={#AppName}-Setup-{#AppVersion}
Compression={#Pack}
SolidCompression=yes
WizardStyle=modern
ChangesAssociations=yes
; Paperwright may hold unsaved work, so Setup never closes it: it asks the reader to (see PrepareToInstall).
CloseApplications=no

[Tasks]
Name: desktopicon; Description: "Create a &desktop shortcut"; Flags: unchecked

[InstallDelete]
; Program files of the version being replaced that the new one may no longer have. Settings and recovery copies are elsewhere.
Type: filesandordirs; Name: "{app}\resources"
Type: filesandordirs; Name: "{app}\locales"
Type: filesandordirs; Name: "{app}\LICENSES"

[Files]
Source: "{#SourceFolder}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\{#ExeName}"; AppUserModelID: "Paperwright.Paperwright"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#ExeName}"; AppUserModelID: "Paperwright.Paperwright"; Tasks: desktopicon

[Registry]
; Offers Paperwright for PDF files ("Open with" and Settings > Default apps). It does not make it the default: that is the reader's choice.
Root: HKA; Subkey: "Software\Classes\{#ProgId}"; ValueType: string; ValueData: "PDF document"; Flags: uninsdeletekey
Root: HKA; Subkey: "Software\Classes\{#ProgId}\DefaultIcon"; ValueType: string; ValueData: "{app}\{#ExeName},0"
Root: HKA; Subkey: "Software\Classes\{#ProgId}\shell\open\command"; ValueType: string; ValueData: """{app}\{#ExeName}"" ""%1"""
Root: HKA; Subkey: "Software\Classes\.pdf\OpenWithProgids"; ValueType: string; ValueName: "{#ProgId}"; ValueData: ""; Flags: uninsdeletevalue
Root: HKA; Subkey: "Software\Classes\Applications\{#ExeName}"; ValueType: string; ValueName: "FriendlyAppName"; ValueData: "{#AppName}"; Flags: uninsdeletekey
Root: HKA; Subkey: "Software\Classes\Applications\{#ExeName}\SupportedTypes"; ValueType: string; ValueName: ".pdf"; ValueData: ""
Root: HKA; Subkey: "Software\Classes\Applications\{#ExeName}\shell\open\command"; ValueType: string; ValueData: """{app}\{#ExeName}"" ""%1"""
Root: HKA; Subkey: "Software\{#AppName}"; Flags: uninsdeletekey
Root: HKA; Subkey: "Software\{#AppName}\Capabilities"; ValueType: string; ValueName: "ApplicationName"; ValueData: "{#AppName}"
Root: HKA; Subkey: "Software\{#AppName}\Capabilities"; ValueType: string; ValueName: "ApplicationDescription"; ValueData: "Offline PDF editor"
Root: HKA; Subkey: "Software\{#AppName}\Capabilities\FileAssociations"; ValueType: string; ValueName: ".pdf"; ValueData: "{#ProgId}"
Root: HKA; Subkey: "Software\RegisteredApplications"; ValueType: string; ValueName: "{#AppName}"; ValueData: "Software\{#AppName}\Capabilities"; Flags: uninsdeletevalue

[Run]
Filename: "{app}\{#ExeName}"; Description: "Start {#AppName}"; Flags: nowait postinstall skipifsilent

[Code]
{ A program file cannot be opened for writing while it runs. }
function IsRunning(): Boolean;
var
  Exe: String;
  Stream: TFileStream;
begin
  Result := False;
  Exe := ExpandConstant('{app}\{#ExeName}');
  if not FileExists(Exe) then
    Exit;
  try
    Stream := TFileStream.Create(Exe, fmOpenReadWrite or fmShareExclusive);
    Stream.Free;
  except
    Result := True;
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  if IsRunning() then
    Result := 'Paperwright is open. Save your work and close it, then try again.';
end;

function InitializeUninstall(): Boolean;
begin
  Result := True;
  while IsRunning() do
    if SuppressibleMsgBox('Paperwright is open. Save your work and close it, then choose Retry.', mbError, MB_RETRYCANCEL, IDCANCEL) <> IDRETRY then
    begin
      Result := False;
      Exit;
    end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Data: String;
begin
  if CurUninstallStep <> usPostUninstall then
    Exit;
  Data := ExpandConstant('{userappdata}\paperwright');
  if DirExists(Data) then
    if SuppressibleMsgBox('Also delete Paperwright''s settings, its list of recent documents and any recovery copies of unsaved work?' + #13#10 + #13#10 +
      'Your PDF files are not affected. Choose No if you may install Paperwright again.', mbConfirmation, MB_YESNO or MB_DEFBUTTON2, IDNO) = IDYES then
      DelTree(Data, True, True, True);
end;
