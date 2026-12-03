@echo off
cd /d "%~dp0"

where powershell >nul 2>nul
if errorlevel 1 (
  echo.
  echo   δ�ҵ� PowerShell���޷����������ݷ�ʽ��
  echo   ����ֱ��˫����Ŀ¼�µġ�������������.cmd����
  echo.
  pause
  exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -Command "$s=(New-Object -ComObject WScript.Shell).CreateShortcut([Environment]::GetFolderPath('Desktop')+'\XINHU ��������.lnk'); $s.TargetPath='%~dp0������������.cmd'; $s.WorkingDirectory='%~dp0'; $s.IconLocation='%SystemRoot%\System32\shell32.dll,13'; $s.Description='XINHU �������� v0.9.24'; $s.Save()"
if errorlevel 1 (
  echo.
  echo   ���������ݷ�ʽʧ�ܡ�
  echo   ����ֱ��˫����Ŀ¼�µġ�������������.cmd����
  echo.
  pause
  exit /b 1
)

echo.
echo   �������洴����XINHU �������ࡹ��ݷ�ʽ��
pause
