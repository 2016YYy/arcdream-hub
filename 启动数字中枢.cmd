@echo off
cd /d "%~dp0"
title XINHU �������� v0.9.24

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   δ�ҵ� Node.js��
  echo   ���Ȱ�װ Node.js 24 ����߰汾��https://nodejs.org/
  echo.
  pause
  exit /b 1
)

node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)"
if errorlevel 1 (
  echo.
  echo   Node.js �汾̫�ͣ����汾��Ҫ 24 ����ߡ�
  echo   ��ǰ�汾��
  node -p "process.versions.node"
  echo   ���ص�ַ��https://nodejs.org/
  echo.
  pause
  exit /b 1
)

if not exist "app\server.mjs" (
  echo.
  echo   �ļ����������Ҳ��� app\server.mjs
  echo   �����½�ѹ����ѹ���������ԡ�
  echo.
  pause
  exit /b 1
)

set NODE_NO_WARNINGS=1
echo.
echo   XINHU �������� v0.9.24
echo   www.xinhuwangluo.com
echo.
echo   ������������������Զ��򿪡���
echo   ������ڲ�Ҫ�أ��ص������ͣ�ˡ�
echo.
node "app\server.mjs"
echo.
echo   ������ֹͣ��
pause
