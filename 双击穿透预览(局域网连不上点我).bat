@echo off
chcp 65001 >nul
cd /d "%~dp0"
set NO_PROXY=localhost,127.0.0.1
echo ========================================================
echo   正在启动「内网穿透 Tunnel 模式」手机真机预览
echo   已安装 @expo/ngrok 并绕开虚拟网卡与校园网/防火墙隔离！
echo   请等待二维码下方的地址变成 exp://xxxx.exp.direct 后用手机扫码
echo ========================================================
call npx.cmd expo start --tunnel -c
pause
