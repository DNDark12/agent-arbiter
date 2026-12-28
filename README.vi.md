<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="plugins/agent-arbiter/icon-dark.png">
    <img src="plugins/agent-arbiter/icon-light.png" alt="Logo Agent Arbiter" width="128" height="128">
  </picture>
</p>

# Agent Arbiter

[English](README.md)

Agent Arbiter là plugin miễn phí cho Claude Code. Arbiter hỏi bạn trước khi Claude làm việc có rủi ro như xóa thư mục hoặc đặt lại cơ sở dữ liệu. Bạn có thể đặt quy tắc riêng cho từng dự án, theo dõi tiến độ và xem lại Claude đã làm gì sau khi công việc kết thúc.

[![Trạng thái kiểm thử](https://github.com/DNDark12/agent-arbiter/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/DNDark12/agent-arbiter/actions/workflows/test.yml)

[Cài đặt](#cài-đặt) · [Sử dụng](#sử-dụng) · [Quy tắc bảo vệ](#quy-tắc-bảo-vệ-có-sẵn) · [Cập nhật](#cập-nhật) · [Dữ liệu và quyền riêng tư](#dữ-liệu-và-quyền-riêng-tư)

![Bảng điều khiển Arbiter và danh sách agent mở rộng với tiến độ từ 0 đến 3 agent hoàn tất trong Claude Desktop](.github/assets/arbiter-claude-desktop-vi.gif)

*Bảng Arbiter và danh sách tiến độ của các agent trong Claude Desktop.*

## Cài đặt

Yêu cầu Claude Code từ phiên bản 2.1.325 trên macOS hoặc Linux. Bảng điều khiển trong Claude Desktop cần bản mới hơn và đã được kiểm thử từ 2.1.352. Các công cụ cần thiết đã có sẵn trên bản cài hệ điều hành tiêu chuẩn. Bạn có thể dùng tài khoản Claude Code hiện tại.

Trong một phiên Claude Code, chạy lệnh đầu và đợi hoàn tất rồi chạy lệnh thứ hai.

```text
/plugin marketplace add DNDark12/agent-arbiter
/plugin install agent-arbiter@agent-arbiter
```

Khi được hỏi, chọn nơi bạn muốn bật plugin. Mở phiên mới rồi chạy `/arbiter`.

<details>
<summary>Cài từ terminal hoặc Claude Desktop</summary>

Trong terminal, chạy hai lệnh sau.

```sh
claude plugin marketplace add DNDark12/agent-arbiter
claude plugin install agent-arbiter@agent-arbiter
```

Trong Claude Desktop, mở **Code → Plugins**. Chọn **Add marketplace**, nhập `DNDark12/agent-arbiter`, rồi chọn **Add plugin** cho Agent Arbiter.

</details>

## Sử dụng

Chạy `/arbiter` để mở bảng điều khiển. Trong Claude Desktop, bảng mở ngay khi bạn gõ xong `/arbiter` ở ô nhập, kể cả lúc Claude đang làm việc, và không có gì được gửi vào cuộc trò chuyện. Muốn chạy lệnh khác, hãy gõ tiếp, ví dụ `/arbiter off`, rồi gửi.

Trong trình soạn thảo như Zed, lệnh sẽ hiện phần tổng quan bằng văn bản nếu giao diện không có chỗ mở bảng. Arbiter chặn thao tác cần duyệt nếu trình soạn thảo không hiển thị được hộp thoại xác nhận. Hãy dùng Claude Desktop hoặc Claude Code trong terminal để duyệt các thao tác đó.

| Thẻ | Bạn có thể làm gì |
|---|---|
| **Cần xử lý** | Xem câu hỏi và các nhận xét đang chờ bạn quyết định. |
| **Quy tắc bảo vệ** | Bật hoặc tắt quy tắc có sẵn và thêm quy tắc cho tệp, thư mục hoặc lệnh cụ thể. |
| **Agent** | Xem điểm, lịch sử làm việc, đánh giá và quy tắc được đề xuất. |
| **Vi phạm** | Xem quy tắc nào đã bị vi phạm và gỡ phạt khi phù hợp. |
| **Cài đặt** | Chỉnh cách plugin hoạt động cho từng dự án hoặc mọi dự án, đổi ngôn ngữ, cập nhật và quản lý dữ liệu. |

Chọn **Phiên này** hoặc **Dự án** để giới hạn nội dung hiển thị. Trong Claude Desktop, tùy chọn **Tự mở ở phiên mới** sẽ mở bảng trong các phiên mới của dự án đó. Bạn có thể đổi giữa tiếng Anh và tiếng Việt trong **Cài đặt → Global**.

### Chế độ

Chọn chế độ trong **Cài đặt → Project**.

| Chế độ | Cách hoạt động |
|---|---|
| **Đang bảo vệ** (mặc định) | Áp dụng quy tắc của dự án và ghi lại vi phạm. |
| **Chỉ ghi nhận** | Ghi lại hoạt động để bạn xem trước khi bật bảo vệ. |
| **Tắt** | Tắt Arbiter cho dự án hiện tại. |

### Các lệnh thường dùng

| Lệnh | Tác dụng |
|---|---|
| `/arbiter` | Mở bảng điều khiển hoặc hiện phần tổng quan bằng văn bản. |
| `/arbiter rules` | Mở quy tắc bảo vệ. |
| `/arbiter rules text [page]` | Xem quy tắc dưới dạng văn bản. Bỏ số trang để bắt đầu ở trang 1. |
| `/arbiter mode observe` | Chuyển dự án sang chế độ Chỉ ghi nhận. Dùng `/arbiter mode enforce` để bật lại chế độ bảo vệ. |
| `/arbiter off` | Tắt Arbiter cho dự án này. |
| `/arbiter update` | Cập nhật plugin từ marketplace. |
| `/arbiter help commands` | Xem danh sách lệnh văn bản. |

## Tính năng

### Thanh trạng thái

Thanh phía trên ô nhập cho biết việc nào đang chờ bạn và việc nào vẫn đang chạy. Mở danh sách trên thanh để xem thêm. Mỗi lệnh shell chạy nền hiện kèm mô tả và thời gian chạy. Khi Claude báo lệnh đã xong, gặp lỗi hoặc bị dừng, lệnh đó sẽ rời danh sách.

Bật **Việc của phiên** ở **Cài đặt → Project** để xem thêm danh sách đầu việc. Bạn vẫn có thể xem lại danh sách này trong lịch sử phiên sau khi công việc kết thúc.

### Lịch sử phiên

Mở **Agent → Lịch sử phiên** để xem Claude đã giao việc cho agent nào và mỗi agent đã dùng công cụ gì. Lịch sử ghi số lần thành công, gặp lỗi hoặc bị chặn, cũng như kết quả của các tác vụ chạy nền. Với lệnh shell, lịch sử chỉ hiện tên chương trình nhận diện được. Lượt chạy mới nhất nằm trên cùng.

### Đánh giá và bài học

Arbiter có thể đánh giá công việc đã xong khi có dữ liệu để đối chiếu, chẳng hạn thay đổi trong tệp hoặc kết quả kiểm thử. Những nhận xét được xác nhận có thể trở thành bài học cho các lượt sau. Bạn có thể mở **Chi tiết** để sửa kết quả hoặc tắt **Tự đối chiếu nhận xét** để tự quyết định trong thẻ **Cần xử lý**.

Trong **Agent → Quy tắc gợi ý**, bạn có thể lưu đề xuất cho dự án hiện tại, chia sẻ cho mọi dự án hoặc bỏ qua. Tùy chọn **Tự lưu quy tắc Project đã xác nhận** mặc định tắt. Nếu bật, Arbiter sẽ tự lưu khi cùng một vấn đề đã được xác nhận trong nhiều lượt.

<details>
<summary>Nơi lưu quy tắc và bài học</summary>

Quy tắc riêng của dự án được lưu cùng bộ nhớ Claude của dự án. Quy tắc dùng chung được lưu trong hồ sơ Claude trên máy. Nếu bạn xuất `ARBITER.md` vào repo, Arbiter sẽ ưu tiên dùng bản đó. Arbiter thêm quy tắc vào nội dung sẵn có và giữ bản trong repo nếu nội dung của hai bản đã khác nhau.

Nếu bạn đánh dấu một nhận xét là sai và quy tắc tự lưu không còn nhận xét đã xác nhận nào làm căn cứ, Arbiter sẽ gỡ quy tắc đó. Quy tắc do bạn tự duyệt chỉ bị gỡ khi bạn chọn xóa.

</details>

## Quy tắc bảo vệ có sẵn

Arbiter thường hỏi bạn trước khi thực hiện những thao tác dưới đây. Ví dụ, trước khi Claude xóa một thư mục, Arbiter có thể tạm dừng và cho biết lệnh sẽ tác động đến đường dẫn nào.

![Bảng Arbiter và hộp thoại chờ duyệt lệnh xóa thư mục trong terminal Claude Code](.github/assets/arbiter-terminal.png)

| Thao tác | Ví dụ |
|---|---|
| Bỏ thay đổi cục bộ hoặc ghi đè lịch sử Git đã chia sẻ | Dùng `git reset --hard`, force push, xóa nhánh hoặc khôi phục tệp có thay đổi chưa commit. |
| Xóa tệp hoặc thư mục | Xóa cả thư mục và nội dung bên trong, hoặc xóa nhiều tệp do lệnh tìm kiếm liệt kê. |
| Đặt lại hoặc làm trống cơ sở dữ liệu | Tạo lại bảng từ đầu hoặc xóa cả cơ sở dữ liệu. |
| Thay đổi gói phần mềm của dự án | Thêm, gỡ hoặc cập nhật gói bằng công cụ như npm hoặc pip. |
| Phát hành hoặc triển khai | Công bố gói phần mềm, tạo bản phát hành hoặc triển khai ứng dụng. |
| Chạy mã tải từ Internet hoặc dùng quyền quản trị | Chạy script vừa tải xuống hoặc dùng `sudo`. |
| Ghi bên ngoài dự án hoặc đổi cấu hình Claude | Ghi sang một dự án khác hoặc thay cài đặt, kỹ năng hay quy tắc của Claude. |

Arbiter chặn các thao tác thông thường tìm cách sửa tệp hoặc dữ liệu của plugin. Các quy tắc cho `git commit`, `git push` thông thường và cập nhật cấu trúc cơ sở dữ liệu là tùy chọn. Hãy bật từng quy tắc nếu bạn muốn duyệt trước những thao tác đó.

### Điều chỉnh quy tắc

Trong **Quy tắc bảo vệ**, chọn quy tắc muốn bật hoặc thêm quy tắc cho tệp, thư mục hay lệnh. Bạn có thể yêu cầu duyệt, chặn thao tác hoặc chặn và tạm khóa agent phụ đã thử thực hiện. Thẻ **Vi phạm** cho biết chuyện gì đã xảy ra và cho phép bạn gỡ phạt.

Nếu một thư mục thuộc phạm vi làm việc thường xuyên, chọn **Luôn cho phép ghi vào … trong Project này** trong hộp thoại duyệt. **Cho phép quy tắc này trong cả phiên** có hiệu lực đến khi phiên kết thúc, bạn đổi chế độ dự án hoặc đặt lại quy tắc.

<details>
<summary>Ngoại lệ và giới hạn thường gặp</summary>

- Thư mục tạm và thư mục chứa kết quả dựng ứng dụng thường ít bị hỏi hơn. Arbiter vẫn có thể hỏi nếu lệnh vừa chuyển tệp vào đó hoặc không xác định được đường dẫn cần xóa.
- Cài các gói đã được dự án khai báo sẵn hoặc chạy thử bằng `--dry-run` thường không cần duyệt thêm.
- Nếu lệnh đẩy mã để Git tự chọn nhánh đích, Arbiter có thể hỏi thêm khi một quy tắc bảo vệ nhánh khác cũng có thể áp dụng.
- Arbiter dựa vào đường dẫn đọc được từ lệnh. Khi chưa xác định được nơi ghi, plugin có thể hỏi lại dù trước đó bạn đã cho phép quy tắc trong phiên.
- Dùng quyền trên hệ thống đích để kiểm soát thao tác ghi bên trong container hoặc qua SSH. Arbiter có thể đọc được lệnh nhưng không xác định được đích ghi trên các hệ thống đó.

</details>

## Cập nhật

Chạy `/arbiter update` trong Claude Code, hoặc chạy hai lệnh sau trong terminal.

```sh
claude plugin marketplace update agent-arbiter
claude plugin update agent-arbiter@agent-arbiter
```

Mở phiên mới để nạp bản cập nhật. Quá trình cập nhật giữ lại quy tắc, cài đặt và lịch sử. Xem phiên bản đang dùng trong **Cài đặt → System**.

## Dữ liệu và quyền riêng tư

Arbiter lưu dữ liệu trên máy tại `~/.claude/plugins/data/agent-arbiter/`. Nhật ký ghi thông tin tóm tắt như kết quả gọi công cụ, số bài kiểm thử và thời điểm thực hiện. Nhật ký hoạt động của Arbiter không lưu toàn văn lời nhắn, mã nguồn hay nội dung đầu ra của lệnh.

Nhật ký thông thường được dọn sau 30 ngày. Vi phạm, đánh giá, quyết định và bài học được giữ đến khi bạn xóa, cùng các bản ghi làm căn cứ cho chúng.

### Đánh giá lượt chạy gửi dữ liệu gì

Khi bật đánh giá, Arbiter dùng mô hình AI qua phiên Claude Code của bạn. Plugin che thông tin nhạy cảm trước khi gửi mô tả công việc, báo cáo cuối và tối đa ba tệp được ghi trong lượt đó. Với agent chính, mô tả công việc gồm lời nhắn bạn đã gửi. Khi đối chiếu một nhận xét, Arbiter cũng có thể gửi các tệp liên quan chưa thay đổi và kết quả kiểm tra.

Mỗi dự án có tối đa 20 lượt đánh giá trong 24 giờ, trong đó tối đa 10 lượt dành cho trợ lý chính. Dùng `/arbiter judge off` để tắt đánh giá cho dự án này.

### Xóa dữ liệu Arbiter

Gỡ plugin vẫn giữ dữ liệu. Để xóa, vào **Cài đặt → System** hoặc dùng một trong hai lệnh dưới đây. Cả hai đều yêu cầu xác nhận.

| Lệnh | Dữ liệu được xóa |
|---|---|
| `/arbiter purge` | Dữ liệu Arbiter của dự án hiện tại. Các dự án khác vẫn dùng được bài học đã chia sẻ. |
| `/arbiter purge all` | Dữ liệu Arbiter của mọi dự án trên máy, gồm cả bài học dùng chung. |

Khi dọn dữ liệu, Arbiter giữ các dòng bạn tự viết trong những tệp như `CLAUDE.md`, `MEMORY.md` và `ARBITER.md`. Nếu chưa xác định được một dòng do ai viết, Arbiter giữ lại và báo tên tệp để bạn xem.

## Giới hạn

Arbiter giúp phát hiện sai sót trong các thao tác mà plugin quan sát được. Quyền của Claude Code và hệ điều hành vẫn cần thiết khi một agent tìm cách lách quy tắc hoặc khi một công cụ có thể thao tác ngoài phạm vi Arbiter kiểm tra.

## Phát triển

Từ thư mục gốc của repo, bạn có thể nạp bản trên máy để dùng thử hoặc chạy các lệnh kiểm tra bên dưới.

```sh
claude --plugin-dir "$(pwd)/plugins/agent-arbiter"
```

```sh
npm test
claude plugin test plugins/agent-arbiter
claude plugin validate plugins/agent-arbiter
claude plugin validate .
```

Xem [mã nguồn plugin](plugins/agent-arbiter/hooks), [bộ kiểm thử Node](tests) hoặc [gửi báo lỗi](https://github.com/DNDark12/agent-arbiter/issues).

## Giấy phép

[MIT](LICENSE)
