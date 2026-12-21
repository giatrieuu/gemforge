# Tài liệu GemForge 1.0.2

Quay về [README chính thức](../README.md). Nếu mới dùng GemForge, hãy bắt đầu ở nhóm tài liệu người dùng bên dưới. Tên nút tiếng Anh trong các hướng dẫn được đối chiếu với giao diện trong mã nguồn; giao diện đã dịch có thể hiển thị tiếng Việt.

## 1. Tài liệu người dùng GemForge 1.0.2

| Tài liệu | Nội dung |
| --- | --- |
| [Bắt đầu nhanh (Quickstart VI)](../GF-QUICKSTART-VI.md) | Quy trình cài đặt và kiểm tra nhanh GemForge 1.0.2 Unified |
| [Cài đặt trên máy mới](GF-INSTALL-NEW-PC.md) | Cài đặt Windows, xác minh SHA-256, pair Gemini/ChatGPT, bật Unified Engine & Project Lock |
| [Thiết lập Multi-PC & Suffix](GF-MULTI-PC-SETUP.md) | Cấu hình Connector Suffix theo từng máy, bảo vệ routing và thu hồi quyền máy cũ |
| [Sao lưu & khôi phục](GF-BACKUP-RESTORE.md) | Backup/Import cài đặt, sao lưu dữ liệu cục bộ và rollback |
| [Xử lý sự cố](GF-TROUBLESHOOTING.md) | Khắc phục lỗi bridge, extension stamp, pairing, model picker và Multi-PC |
| [Hướng dẫn cài đặt từ A–Z](HUONG_DAN_CAI_DAT_GEMFORGE_DAY_DU.md) | Cài đặt Windows, Chrome Profile riêng, Gemini accounts, ChatGPT connector tùy chọn, Project và kiểm tra lần đầu |
| [Hướng dẫn sử dụng thực chiến](HUONG_DAN_SU_DUNG_GEMFORGE.md) | Composer, Hybrid Swarm, Plan/Goal/Loop, Rotate Prime, Project Lock, Skills, Memory, Scheduled và troubleshooting |
| [Thiết lập nhiều PC (tổng quan ngắn)](MULTI_PC_SETUP_3MIN.md) | Chuyển cài đặt bằng Backup/Import, đăng ký máy/profile/tunnel độc lập |
| [Ghi chú phát hành 1.0.2](release-notes/v1.0.2.md) | Điểm mới của bản 1.0.2 Unified, companion và protocol |

Lộ trình khuyến nghị: cài đặt và đọc thử một Project → học Composer và quyền truy cập → thử worker độc lập với một tác vụ nhỏ → bật Unified Context Engine / Goal/Loop khi thật sự cần → sao lưu cài đặt trước khi chuyển máy.

## 2. Tài liệu kỹ thuật & tham chiếu

| Nhóm | Tài liệu tham khảo |
| --- | --- |
| Kiến trúc & phát triển | [Thiết lập môi trường phát triển](GF-DEVELOPMENT-SETUP.md), [Handover & Manifests](GF-HANDOVER-MANIFESTS.md), [quy tắc workspace](../AGENTS.md), [roadmap](../GEMFORGE_ROADMAP.md), [đóng góp](../CONTRIBUTING.md) |
| Công cụ & tích hợp | [Setup/reference](setup.md), [tool surface](tool-surface.md), [plugins](plugins.md), [Windows dictation](windows-dictation.md), [Codex desktop bridge](codex-desktop-bridge.md) |
| Vòng đời chat và recovery | [Recovery inventory](recovery-inventory.md), [ChatGPT turn signals](chatgpt-turn-signals.md), [usage/model attribution](usage-model-attribution.md), [setup/recovery refinement](setup-and-recovery-refinement.md) |
| Nền tảng & kiểm thử | [Linux desktop](linux-desktop-design.md), [Linux acceptance](linux-desktop-gtk-live-acceptance.md), [Pet acceptance](pet/ACCEPTANCE.md) |
| Phát hành và giấy phép | [Changelog](../CHANGELOG.md), [release notes](release-notes/), [giấy phép](../LICENSE), [thông báo bên thứ ba](../THIRD-PARTY-NOTICES.txt), [giấy phép thư mục](licenses/README.md), [plugin licenses](plugin-licenses.md), [plugin notice audit](plugin-notice-audit.md) |

### Điểm đối chiếu hiện hành trong repository

- Phiên bản và giao thức: [`src/main/version.ts`](../src/main/version.ts), [`extension/manifest.json`](../extension/manifest.json).
- Định danh cổng, connector và UI: [`src/shared/browser-bridge.ts`](../src/shared/browser-bridge.ts), [`src/shared/connector-names.ts`](../src/shared/connector-names.ts), [`src/renderer/index.html`](../src/renderer/index.html).
- Quyền, lưu trữ và thiết lập: [`src/main/config.ts`](../src/main/config.ts), [`src/main/project-lock.ts`](../src/main/project-lock.ts), [`src/main/project-memory.ts`](../src/main/project-memory.ts), [`src/main/settings-backup.ts`](../src/main/settings-backup.ts).
