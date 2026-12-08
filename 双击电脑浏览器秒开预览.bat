@echo off
chcp 65001 >nul
cd /d "%~dp0"
set NO_PROXY=localhost,127.0.0.1
echo ========================================================
echo   正在启动「电脑浏览器直接预览」模式（100%% 不受网络/防火墙影响！）
echo   稍后会自动打开电脑浏览器（或手动访问 http://localhost:8081 ）
echo   提示：在浏览器按 F12 再按 Ctrl+Shift+M 即可切换成手机竖屏尺寸！
echo ========================================================
call npx.cmd expo start --web -c
pause
