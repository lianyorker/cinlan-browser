#!/bin/bash
# Cinlan Browser Linux 启动器——与 启动.cmd 对应。
# 需要 Xvfb 提供虚拟显示才能跑「有头」窗口；纯无头可以不用。
cd "$(dirname "$0")" || exit 1

NODE=node
[ -x ./runtime/node ] && NODE=./runtime/node

echo
echo "  Cinlan Browser"
echo "  ----------------------------------------"
echo "  正在启动 API 服务（没有管理界面）。"
echo "  Ctrl+C 停止服务。"
echo

# 有 xvfb-run 就裹一层，让有头窗口能开；没有就只支持 --headless。
if command -v xvfb-run >/dev/null 2>&1; then
    exec xvfb-run -a "$NODE" src/main.mjs "$@"
else
    exec "$NODE" src/main.mjs "$@"
fi
