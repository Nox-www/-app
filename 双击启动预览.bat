@echo off
chcp 65001 >nul
cd /d "%~dp0"
set NO_PROXY=localhost,127.0.0.1
set REACT_NATIVE_PACKAGER_HOSTNAME=192.168.16.243
echo ==================================================
echo   正在以真实网卡 (192.168.16.243) 启动局域网预览...
echo   (若手机不在 192.168.16.x 同一热点下，请改用穿透或浏览器预览)
echo ==================================================
call npx.cmd expo start -c
pause
