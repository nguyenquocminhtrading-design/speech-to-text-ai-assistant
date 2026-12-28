Đã sửa đúng lỗi recovery legacy Phase 1.

- [backend/main.py](</C:/Users/Acer/Desktop/My carrer/speech to text/backend/main.py>) giờ schedule recovery legacy qua `asyncio.to_thread`, có `PENDING_JOBS` chống chạy trùng; không còn gọi `asyncio.run()` trên startup event loop.
- Worker recovery mới chỉ tạo insights/cập nhật trạng thái; không ghi `item.segments`, nên giữ nguyên segments gốc. Thành công: `completed`, summary có dữ liệu, `error_message=None`; thất bại vẫn giữ transcript/segments và lưu lỗi rõ ràng.
- Đã thêm test startup thực qua `with TestClient(main.app)` trên DB tạm, xác minh 2 segments gốc giữ nguyên: [test_api.py](</C:/Users/Acer/Desktop/My carrer/speech to text/backend/tests/test_api.py>).
- Đã cập nhật [verification-phase1.md](</C:/Users/Acer/Desktop/My carrer/speech to text/reports/verification-phase1.md>) mục “Audit fix round 1”.

Kết quả:

```text
python -m pytest backend/tests -q
6 passed, 3 warnings in 3.90s

python -m py_compile backend/main.py
exit 0
```

ESLint chạy qua `cmd /c npx` vì PowerShell chặn `npx.ps1`; không có `no-undef`, nhưng exit 1 vì 15 lỗi hooks/refs và 2 warnings có sẵn ngoài phạm vi Phase 1.

Không đọc/in `.env`, không chạm DB/audio thật hay record id 15, không commit.