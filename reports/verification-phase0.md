# Verification — Phase 0 (backup & baseline)

- Thời điểm: 20261228-165500
- Backup DB: `backups\phase0-20261228-165500\backend-database.db`
- SHA-256: `47bf5324bc1c412ef82ca1467ad5e58e1f56f8f03a5e689e157b2cf9f6947179`
- integrity_check: `ok`
- Tổng record: 15 (ids: 1..15)
- Theo status: {'completed': 14, 'processing': 1}
- Tasks: 22
- Audio files đã copy: 0
- WAL/SHM tại thời điểm backup: {'database.db-wal': 94792, 'database.db-shm': 32768}

Không sửa source/DB/.env. Bản backup được tạo bằng sqlite3 backup API (an toàn với WAL).