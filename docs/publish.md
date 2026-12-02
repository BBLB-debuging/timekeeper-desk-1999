# 手动上传源码到 GitHub

解压源码包，找到同时包含 README.md、.gitignore、office、intake 和 scripts 的目录。可以先按 README 运行测试。安装包、自己的模板、回执和账号数据留在本机。

## 使用 GitHub 网页

1. 创建空仓库，可将仓库名设为 `timekeeper-desk-1999`。保留源码包自带的 README、忽略规则和第三方许可说明。
2. 在空仓库点击 **uploading an existing file**。打开解压后能看到 `README.md` 的那一层，把其中的文件和子目录一起拖入上传区。确认待提交清单包含 `.gitignore`。
3. 填写提交说明，点击 **Commit changes**。完成后，仓库首页应直接显示中文 README，以及 `office/` 和 `intake/` 两个目录。

## 使用 GitHub Desktop

1. 用自己的 GitHub 账号登录 GitHub Desktop，创建一个新的空仓库，填写自己希望使用的仓库名称。
2. 把解压目录中的文件复制到新仓库根目录，包括 .gitignore、RELEASE-MANIFEST.sha256 和 docs。复制后，README.md 应在仓库首页所对应的目录。
3. 在 Changes 检查文件列表，填写提交说明并提交。点击 Publish repository，选择可见范围，核对账号和仓库名后确认上传。

## 使用 Git 命令行

在自己的 GitHub 账号下建立空仓库，取得它的 HTTPS 克隆地址。在新解压的源码目录执行以下命令，将示例地址换成自己的仓库地址。

```powershell
git init -b main
git add --all
git status --short
git commit -m "Import Timekeeper Office sources"
git remote add origin https://github.com/YOUR-NAME/YOUR-NEW-REPOSITORY.git
git push -u origin main
```

源包中的 GitHub 双击入口也可用于同一流程，使用说明见 [README](../README.md)。网站上线需要单独部署 Worker、配置 D1 并与 Windows 执行器配对。[附属站配置](intake.md)
