@echo off
title dumate2api
echo Starting dumate2api proxy...
echo.
cd /d "%~dp0"
if not exist node_modules (
    echo No dependencies needed - pure Node.js
)
rem 绑 0.0.0.0 = 允许局域网其它机器访问（默认 127.0.0.1 仅本机）
rem 局域网调用地址：http://192.168.1.199:9080
set DUMATE2API_HOST=0.0.0.0
node src/server.js
pause
