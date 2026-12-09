# DSH-MultiLLM

## 项目简介

一个能让你配置三个级别的大模型一起工作的插件
<img width="315" height="122" alt="image" src="https://github.com/user-attachments/assets/5b3c447e-03c9-4cdc-884f-0654e0719d88" />


## 功能特性

-节省token

-防止LLM溜号

-充分利用算力

## 环境要求

win10或以上64位系统，DSH版本大于等于 V0.2.2-rc.5

## 安装

1. 将本目录作为本地 bundle 接入 DSH 的 profile。
2. 在 profile 的 `package.json` 的 `dependencies` 中加入 `"@local/multi-model": "link:<本目录绝对路径>"`。
3. 在 profile 的 `dsh.profile.bundles` 数组末尾加入 `"@local/multi-model"`。
4. 确保 profile 的 `node_modules/@local/multi-model` 指向本目录（link 或 junction）。
5. 重启 DeepSeek Harness 使其加载。本插件为纯 JavaScript，无需额外编译或 npm 安装。

## 配置

会话内配置：在模型菜单开启「多模型协作模式」后，选择指导模型（必填）、指导模型推理等级、监控模型（可选）、监控模型推理等级。

持久化位置：`$DSH_HOME/multi-model/state.json`，按会话保存开关状态与所选的指导/监控模型及其推理等级；监控/指导模型取自 DSH 的模型目录。

请勿在配置文件或文档中提交真实令牌、密码等敏感信息。

## 启动与使用

1. 打开某个会话的模型菜单（模型/推理等级根菜单）。
2. 在「启用智能体团队协作」下方开启「多模型协作模式」。
3. 选择指导模型（必填），按需选择监控模型与各自推理等级。
4. 正常发送指令，系统按 监控 → 指导 → 工作 的流程处理：监控模型判定指令是否重要；重要则指导模型给出方案后交工作模型执行，不重要则工作模型直接执行。
5. 输入卡下方三个圆环显示各模型上下文占用，正在工作的模型圆环高亮为蓝色；悬停可查看精确 token 与百分比。

## 数据与隐私

本插件无任何后端数据收集，纯本地插件

## 贡献

感谢提交issue

## 许可证

本项目采用 GNU General Public License v3.0 or later（GPL-3.0-or-later）开源。
完整许可证文本见 [LICENSE](LICENSE)。

Copyright (c) [年份] [版权所有者]
