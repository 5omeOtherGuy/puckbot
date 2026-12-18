# Puckbot releases

## 0.1.0-alpha.1

This first numbered pre-release adds version checks in Settings, `./update.sh`, and `./rollback.sh`. The app checks public GitHub releases when you open General settings. You decide when to install one.

The installer copies only committed plugin files and includes the [MIT license](LICENSE). The update scripts stop if they find a customized plugin or local edits. New bots get the Amp thread label `bot`, so you can filter your threads to just your bots. This release doesn't migrate bot data.

If you already use the unnumbered build, [keep your old copy and install alongside it](README.md#update-or-go-back). Rollback becomes available after your first scripted update. See [known issues and limitations](README.md#limitations) before testing.
