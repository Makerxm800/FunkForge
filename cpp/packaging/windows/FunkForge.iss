#define AppVersion GetEnv("APP_VERSION")

[Setup]
AppId={{65FE1CC9-62F8-4B98-9D79-09A8D24AF56B}
AppName=FunkForge
AppVersion={#AppVersion}
AppVerName=FunkForge Native {#AppVersion}
AppPublisher=Makerxm800
DefaultDirName={autopf}\FunkForge
DefaultGroupName=FunkForge
DisableProgramGroupPage=yes
UninstallDisplayName=FunkForge Native
ArchitecturesAllowed=x64
ArchitecturesInstallIn64BitMode=x64
PrivilegesRequired=admin
OutputDir=.
OutputBaseFilename=FunkForge-Native-{#AppVersion}-Windows-x64-Setup
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
SetupIconFile=..\..\..\assets\logo.ico
UninstallDisplayIcon={app}\FunkForge.exe

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; GroupDescription: "Additional icons:"; Flags: unchecked

[Files]
Source: "..\..\..\dist\stage\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\FunkForge"; Filename: "{app}\FunkForge.exe"
Name: "{autodesktop}\FunkForge"; Filename: "{app}\FunkForge.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\FunkForge.exe"; Description: "Launch FunkForge"; Flags: postinstall nowait skipifsilent
