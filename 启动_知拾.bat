@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在启动 知拾 ...
echo 关闭这个窗口就停止服务
python app.py
pause
