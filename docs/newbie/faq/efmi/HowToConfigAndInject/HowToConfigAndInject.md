# 明日方舟：终末地旧版注入教程（MMT 1.0.94）

::: warning 旧版教程
本文使用 MMT 1.0.94 演示。如果你的设置中有「直接注入」选项，请按[新版 3Dmigoto 注入教程](../DirectInjection/DirectInjection)操作，无需填写启动参数或添加额外 DLL。
:::

![alt text](image-5.png)

如图所示：
- 注入进程路径选择你自己的`Endfield.exe`
- 运行目标路径空着
- 启动参数填写 `-force-d3d11`
- 额外注入一个dll路径，直接点击 `添加当前注入dll` 按钮自动设置

随后点击开始游戏，出现Run.exe的黑窗口

![alt text](image-7.png)

随后从游戏官方启动器启动游戏即可，记得勾选`使用DirectX 11`。

![alt text](image-8.png)

游戏中小键盘0开启绿字就算成功

![alt text](image-6.png)
