param(
  [string]$Title = 'FinanceWorkbench',
  [string]$Body = ''
)
# Windows 10/11 toast notification without any third-party module (BurntToast not required).
# Called by backend/worker/scheduler.js when a scheduled job fails or finishes with warnings.
# Keep this file ASCII-only: Chinese text comes from -Title/-Body arguments.
$ErrorActionPreference = 'Stop'
try {
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
  $tpl = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
  $texts = $tpl.GetElementsByTagName('text')
  $texts.Item(0).AppendChild($tpl.CreateTextNode($Title)) | Out-Null
  $texts.Item(1).AppendChild($tpl.CreateTextNode($Body)) | Out-Null
  $toast = [Windows.UI.Notifications.ToastNotification]::new($tpl)
  $appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)
  exit 0
} catch {
  exit 1
}
