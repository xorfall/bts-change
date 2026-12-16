<#
  compare-docx.ps1 - compares two Word documents with Microsoft Word and saves the result
  as a new document that shows the differences as tracked changes (revisions).

  Called by wordEngine.ts:
    powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File compare-docx.ps1
      -Base <abs path> -Head <abs path> -Out <abs path> -Author <name>

  It prints exactly ONE JSON line on standard output and exits 0 on success, 1 on failure:
    {"ok":true,"revisions":12,"wordVersion":"16.0"}
    {"ok":false,"error":"...","hresult":"0x800A1066"}
  Non-ASCII characters in the JSON are written as \uXXXX escapes, so the line reads the same
  whatever the console code page is. Paths may contain spaces and any Unicode characters: they
  arrive as separate arguments and are only used as .NET strings.

  If COM hands back a Word the user already has open (documents open or its window visible),
  the script leaves that Word running and visible: it closes only the documents it opened and
  restores the settings it changed. Otherwise it quits the Word it started.

  If the machine's execution policy does not allow this script, PowerShell refuses to run it;
  the app then reports E-DOC-002 with PowerShell's message and, when allowed, uses its built-in
  engine. Running it under such a policy is for the machine's administrators to decide (for
  example by signing the script); the app does not work around it.

  Word is driven through COM (Word.Application): invisible, no alerts, macros disabled, both
  inputs opened read-only and not added to the recent files list. A dummy password is given
  so a password-protected document fails instead of waiting for a dialog nobody can answer.
  Application.CompareDocuments arguments, in order:
    OriginalDocument, RevisedDocument,
    Destination = 2 (wdCompareDestinationNew), Granularity = 1 (wdGranularityWordLevel),
    CompareFormatting, CompareCaseChanges, CompareWhitespace, CompareTables, CompareHeaders,
    CompareFootnotes, CompareTextboxes, CompareFields, CompareComments, CompareMoves (all true),
    RevisedAuthor, IgnoreAllComparisonWarnings (true).
  The result is saved with SaveAs2 FileFormat 16 (wdFormatDocumentDefault, .docx). Every
  document is closed without saving and Word quits in the finally block; COM objects are
  released so no WINWORD.EXE is left behind on the normal path.

  This file must stay ASCII only (Windows PowerShell reads BOM-less scripts in the ANSI code page).
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Base,
  [Parameter(Mandatory = $true)][string]$Head,
  [Parameter(Mandatory = $true)][string]$Out,
  [string]$Author = ''
)

$ErrorActionPreference = 'Stop'
try {
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
} catch {
  [Console]::Error.WriteLine('Console output encoding could not be set: ' + $_.Exception.Message)
}
$OutputEncoding = New-Object System.Text.UTF8Encoding($false)

function Write-Result([hashtable]$Result) {
  $json = $Result | ConvertTo-Json -Compress
  $ascii = [regex]::Replace($json, '[^\x00-\x7F]', { param($m) '\u{0:x4}' -f [int][char]$m.Value })
  [Console]::Out.WriteLine($ascii)
  [Console]::Out.Flush()
}

$wdCompareDestinationNew = 2
$wdGranularityWordLevel = 1
$wdFormatDocumentDefault = 16
$wdDoNotSaveChanges = 0
$wdAlertsNone = 0
$msoAutomationSecurityForceDisable = 3
$noPassword = 'no-password-given'

$word = $null
$shared = $false
$oldAlerts = $null
$oldSecurity = $null
$baseDoc = $null
$headDoc = $null
$resultDoc = $null
$exitCode = 1

# Word declares the optional parameters of Documents.Open, SaveAs2, Close and Quit as
# "VARIANT by reference". PowerShell's COM binder cannot pass a plain $true or 16 to such a
# parameter ("Cannot convert the True value of type bool to type Object", 0x80131501), so
# these four calls go through .NET reflection with NAMED arguments: IDispatch receives the
# values as VARIANTs directly. CompareDocuments has typed parameters and is called normally.
function Invoke-Named($Target, [string]$Method, [System.Collections.Specialized.OrderedDictionary]$Named) {
  $names = [string[]]@($Named.Keys)
  $values = [object[]]@($Named.Values)
  return [System.__ComObject].InvokeMember($Method, [System.Reflection.BindingFlags]::InvokeMethod, $null, $Target, $values, $null, $null, $names)
}

function Open-ReadOnly($App, [string]$Path) {
  return Invoke-Named $App.Documents 'Open' ([ordered]@{
    FileName = $Path; ConfirmConversions = $false; ReadOnly = $true; AddToRecentFiles = $false
    PasswordDocument = $noPassword; PasswordTemplate = $noPassword; Revert = $false; NoEncodingDialog = $true
  })
}

try {
  foreach ($path in @($Base, $Head)) {
    if (-not [System.IO.File]::Exists($path)) { throw ('File not found: ' + $path) }
  }
  $outDir = [System.IO.Path]::GetDirectoryName($Out)
  if ($outDir -and -not [System.IO.Directory]::Exists($outDir)) { throw ('Output folder not found: ' + $outDir) }

  $word = New-Object -ComObject Word.Application
  # If COM handed back a Word the user already has open, never hide or quit it (see finally).
  $shared = ($word.Documents.Count -gt 0) -or [bool]$word.Visible
  if (-not $shared) { $word.Visible = $false }
  $oldAlerts = $word.DisplayAlerts
  $word.DisplayAlerts = $wdAlertsNone
  try { $oldSecurity = $word.AutomationSecurity; $word.AutomationSecurity = $msoAutomationSecurityForceDisable } catch {
    [Console]::Error.WriteLine('AutomationSecurity could not be set: ' + $_.Exception.Message)
  }
  $version = [string]$word.Version
  if ($Author -eq '') { $Author = [string]$word.UserName }

  $baseDoc = Open-ReadOnly $word $Base
  $headDoc = Open-ReadOnly $word $Head

  $resultDoc = $word.CompareDocuments($baseDoc, $headDoc, $wdCompareDestinationNew, $wdGranularityWordLevel,
    $true, $true, $true, $true, $true, $true, $true, $true, $true, $true, $Author, $true)
  if ($null -eq $resultDoc) { throw 'Word returned no compared document' }
  $revisions = [int]$resultDoc.Revisions.Count
  [void](Invoke-Named $resultDoc 'SaveAs2' ([ordered]@{ FileName = $Out; FileFormat = $wdFormatDocumentDefault; AddToRecentFiles = $false }))

  Write-Result @{ ok = $true; revisions = $revisions; wordVersion = $version; sharedWord = $shared }
  $exitCode = 0
} catch {
  $ex = $_.Exception
  # Reflection wraps Word's own error in TargetInvocationException; PowerShell in MethodInvocationException.
  while ($null -ne $ex.InnerException -and ($ex -is [System.Management.Automation.MethodInvocationException] -or $ex -is [System.Reflection.TargetInvocationException])) { $ex = $ex.InnerException }
  Write-Result @{ ok = $false; error = [string]$ex.Message; hresult = ('0x{0:X8}' -f $ex.HResult) }
  $exitCode = 1
} finally {
  foreach ($doc in @($resultDoc, $headDoc, $baseDoc)) {
    if ($null -ne $doc) {
      try { [void](Invoke-Named $doc 'Close' ([ordered]@{ SaveChanges = $wdDoNotSaveChanges })) } catch { [Console]::Error.WriteLine('Closing a document failed: ' + $_.Exception.Message) }
    }
  }
  if ($null -ne $word) {
    if ($shared) {
      # The user's own Word: only our documents were closed above; put back what we changed.
      try { if ($null -ne $oldAlerts) { $word.DisplayAlerts = $oldAlerts } } catch { [Console]::Error.WriteLine('DisplayAlerts not restored: ' + $_.Exception.Message) }
      try { if ($null -ne $oldSecurity) { $word.AutomationSecurity = $oldSecurity } } catch { [Console]::Error.WriteLine('AutomationSecurity not restored: ' + $_.Exception.Message) }
    } else {
      try { [void](Invoke-Named $word 'Quit' ([ordered]@{ SaveChanges = $wdDoNotSaveChanges })) } catch { [Console]::Error.WriteLine('Word did not quit: ' + $_.Exception.Message) }
    }
  }
  foreach ($com in @($resultDoc, $headDoc, $baseDoc, $word)) {
    if ($null -ne $com) {
      try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($com) } catch {
        [Console]::Error.WriteLine('Releasing a COM object failed: ' + $_.Exception.Message)
      }
    }
  }
  [GC]::Collect()
  [GC]::WaitForPendingFinalizers()
}
exit $exitCode
