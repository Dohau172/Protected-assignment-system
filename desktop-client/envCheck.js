const os = require('node:os');
const { execFileSync } = require('node:child_process');

/**
 * Module kiểm tra môi trường VM / RDP / AnyDesk / TeamViewer ở mức best-effort (FR-VIEW-01).
 * Nguyên tắc 2 vế theo URD/SRS v1.6:
 *  - Phát hiện: best-effort (ghi nhận giới hạn nếu công cụ ẩn dấu).
 *  - Hành vi khi ĐÃ phát hiện BLOCKED hoặc UNKNOWN: Fail-closed bắt buộc.
 */
function checkEnvironment() {
  const findings = [];
  const platform = os.platform();
  const osBuild = os.release();

  if (platform !== 'win32') {
    return {
      status: 'BLOCKED',
      osBuild,
      findings: [`UNSUPPORTED_OS:${platform}`],
    };
  }

  // Kiểm tra Windows 10 v2004 (build 19041) trở lên
  const parts = osBuild.split('.').map(Number);
  const buildNumber = parts[2] || 0;
  if (buildNumber > 0 && buildNumber < 19041) {
    findings.push(`OS_BUILD_TOO_OLD:${osBuild}`);
    return { status: 'BLOCKED', osBuild, findings };
  }

  // Kiểm tra dấu hiệu phiên RDP qua biến môi trường Windows
  const sessionName = process.env.SESSIONNAME || '';
  if (/^RDP-/i.test(sessionName)) {
    findings.push(`RDP_SESSION_DETECTED:${sessionName}`);
  }

  try {
    // Kiểm tra tiến trình điều khiển từ xa phổ biến (best-effort)
    const taskOutput = execFileSync('tasklist', ['/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      timeout: 5000,
    }).toLowerCase();

    const blockedProcesses = [
      { proc: 'anydesk.exe', tag: 'ANYDESK_RUNNING' },
      { proc: 'teamviewer.exe', tag: 'TEAMVIEWER_RUNNING' },
      { proc: 'teamviewer_service.exe', tag: 'TEAMVIEWER_SERVICE_RUNNING' },
      { proc: 'vmtoolsd.exe', tag: 'VMWARE_GUEST_DETECTED' },
      { proc: 'vboxservice.exe', tag: 'VIRTUALBOX_GUEST_DETECTED' },
    ];
    for (const item of blockedProcesses) {
      if (taskOutput.includes(`"${item.proc}"`)) {
        findings.push(item.tag);
      }
    }

    if (findings.length > 0) {
      return { status: 'BLOCKED', osBuild, findings };
    }
    return { status: 'OK', osBuild, findings: [] };
  } catch (err) {
    // Không xác minh được môi trường → trả UNKNOWN để Backend & Client áp dụng Fail-closed
    return {
      status: 'UNKNOWN',
      osBuild,
      findings: [`ENV_CHECK_ERROR:${err.message}`],
    };
  }
}

module.exports = { checkEnvironment };
