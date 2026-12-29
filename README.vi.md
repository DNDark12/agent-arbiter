<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="plugins/agent-arbiter/icon-dark.png">
    <img src="plugins/agent-arbiter/icon-light.png" alt="Logo Agent Arbiter" width="128" height="128">
  </picture>
</p>

# Agent Arbiter

[English](README.md)

**Agent Arbiter là một phiên tòa thu nhỏ cho các agent trong Claude Code.** Bạn đặt ra luật, còn Arbiter là người phân xử: theo dõi agent làm việc, chặn thao tác phạm luật, chấm điểm kết quả và xử phạt khi cần. Plugin hoàn toàn miễn phí.

- **Có luật.** Thao tác rủi ro như xóa thư mục, xóa trắng cơ sở dữ liệu, force push hay deploy phải chờ bạn đồng ý. Bạn có thể đặt thêm quy tắc riêng cho file, thư mục và câu lệnh.
- **Có xét xử.** Khi agent làm xong, Arbiter đối chiếu kết quả với file vừa sửa và các bài test rồi chấm điểm. Arbiter cũng tự rà lại nhận xét của mình, bạn không phải duyệt từng cái.
- **Có hình phạt.** Agent phụ vi phạm lần đầu thì bị trừ điểm. Tái phạm trong cùng lượt chạy thì vào tù, tức là bị khóa 7 ngày.
- **Có án lệ.** Vi phạm và lỗi đã xác nhận trở thành bài học, để agent sau biết mà tránh.
- **Có ân xá.** Bạn là người quyết định cuối cùng và có thể gỡ phạt bất cứ lúc nào.

Nhật ký nằm trên máy bạn. Việc đánh giá chạy qua chính phiên Claude Code của bạn, bỏ qua các file bí mật thường gặp như `.env` và che những thông tin nhạy cảm nhận ra được. Bạn có thể tắt đánh giá nếu không cần.

[![Trạng thái kiểm thử](https://github.com/DNDark12/agent-arbiter/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/DNDark12/agent-arbiter/actions/workflows/test.yml)

[Cài đặt](#cài-đặt) · [Sử dụng](#sử-dụng) · [Tính năng](#tính-năng) · [Quy tắc bảo vệ](#quy-tắc-bảo-vệ-có-sẵn) · [Cập nhật](#cập-nhật) · [Dữ liệu và quyền riêng tư](#dữ-liệu-và-quyền-riêng-tư)

![Bảng Arbiter và danh sách agent đang chạy trong Claude Desktop](.github/assets/arbiter-claude-desktop-vi.gif)

*Bảng Arbiter và tiến độ của các agent trong Claude Desktop.*

## Cài đặt

Yêu cầu macOS hoặc Linux và Claude Code từ 2.1.325 trở lên. Nếu muốn dùng bảng điều khiển trong Claude Desktop, bạn cần bản 2.1.352 trở lên. Không phải cài thêm công cụ nào khác, plugin dùng luôn tài khoản Claude Code bạn đang đăng nhập.

Mở Claude Code và chạy lần lượt hai lệnh sau:

```text
/plugin marketplace add DNDark12/agent-arbiter
/plugin install agent-arbiter@agent-arbiter
```

Chọn phạm vi bật plugin khi được hỏi, sau đó mở phiên mới và gõ `/arbiter`.

<details>
<summary>Cài từ terminal hoặc Claude Desktop</summary>

Trong terminal:

```sh
claude plugin marketplace add DNDark12/agent-arbiter
claude plugin install agent-arbiter@agent-arbiter
```

Trong Claude Desktop: mở **Code → Plugins**, chọn **Add marketplace**, nhập `DNDark12/agent-arbiter`, rồi bấm **Add plugin** ở mục Agent Arbiter.

</details>

## Sử dụng

Gõ `/arbiter` để mở bảng. Trong Claude Desktop, bảng tự bật ngay khi bạn gõ xong mà không cần gửi, kể cả lúc Claude đang chạy. Nếu muốn dùng lệnh khác thì cứ gõ tiếp rồi gửi như bình thường, ví dụ `/arbiter off`.

Một số trình soạn thảo như Zed không hỗ trợ giao diện bảng, nên Arbiter sẽ hiện bản tóm tắt dạng chữ. Nếu trình soạn thảo đó cũng không mở được hộp thoại xác nhận, Arbiter sẽ chặn luôn mọi thao tác cần bạn duyệt. Khi đó, hãy chuyển sang Claude Desktop hoặc Claude Code trong terminal.

| Thẻ | Dùng để |
|---|---|
| **Cần xử lý** | Duyệt các thao tác đang chờ xác nhận và xem lại nhận xét cần phản hồi. |
| **Quy tắc bảo vệ** | Bật, tắt quy tắc có sẵn hoặc tạo quy tắc riêng cho file, thư mục, câu lệnh. |
| **Agent** | Xem điểm số, lịch sử làm việc, nhận xét và quy tắc được gợi ý. |
| **Vi phạm** | Xem các quy tắc đã bị vi phạm và gỡ phạt cho agent khi cần. |
| **Cài đặt** | Chỉnh cách hoạt động theo dự án hoặc toàn cục, đổi ngôn ngữ, cập nhật và xóa dữ liệu. |

Chọn **Phiên này** nếu chỉ muốn xem hoạt động trong phiên hiện tại, hoặc **Dự án** để xem toàn bộ lịch sử của cả dự án. Trong Claude Desktop, bật **Tự mở ở phiên mới** nếu muốn bảng tự động hiện mỗi lần mở phiên mới. Đổi ngôn ngữ Anh/Việt ở **Cài đặt → Global**.

### Chế độ

Đổi chế độ ở **Cài đặt → Project**.

| Chế độ | Cách hoạt động |
|---|---|
| **Đang bảo vệ** (mặc định) | Áp dụng quy tắc (hỏi hoặc chặn) và ghi nhận vi phạm. |
| **Chỉ ghi nhận** | Chỉ ghi lại hoạt động để bạn xem thử trước khi bật bảo vệ, không hỏi hay chặn. |
| **Tắt** | Ngừng hoạt động trong dự án này. |

### Các lệnh thường dùng

| Lệnh | Tác dụng |
|---|---|
| `/arbiter` | Mở bảng điều khiển, hoặc xem tóm tắt dạng chữ. |
| `/arbiter rules` | Mở mục Quy tắc bảo vệ. |
| `/arbiter rules text [page]` | Xem danh sách quy tắc dạng chữ (bỏ số trang để xem từ trang 1). |
| `/arbiter mode observe` | Chuyển sang Chỉ ghi nhận. Bật lại bằng `/arbiter mode enforce`. |
| `/arbiter off` | Tắt Arbiter trong dự án này. |
| `/arbiter update` | Cập nhật plugin từ marketplace. |
| `/arbiter help commands` | Xem các lệnh dạng chữ khác. |

## Tính năng

### Thanh trạng thái

Thanh nằm phía trên ô nhập cho biết việc nào đang chờ bạn duyệt và việc nào đang chạy. Bấm mở để xem chi tiết: mỗi agent hiện kèm tên công việc được giao, còn lệnh chạy nền hiện kèm mô tả và thời gian chạy. Khi Claude báo lệnh đã xong, lỗi hoặc bị dừng, mục đó tự biến mất.

Muốn theo dõi thêm danh sách đầu việc, bật **Việc của phiên** ở **Cài đặt → Project**. Phiên kết thúc rồi, bạn vẫn xem lại được danh sách này trong **Lịch sử phiên**.

### Lịch sử phiên

Vào **Agent → Lịch sử phiên** để xem Claude đã gọi những agent nào và từng agent dùng công cụ gì. Bạn sẽ thấy rõ số lượt thành công, lỗi hay bị chặn, cùng trạng thái của các tác vụ chạy nền (xong, lỗi hay bị dừng). Với lệnh shell, Arbiter chỉ hiện tên chương trình nhận diện được thay vì cả dòng lệnh dài. Lượt mới nhất nằm trên cùng.

Mỗi lượt chạy được đặt theo tên công việc, kèm loại agent ở bên cạnh. Arbiter chỉ lưu tên công việc này, không lưu toàn bộ prompt hay câu trả lời của agent. Cần xem chi tiết, bạn mở trực tiếp trong Claude Code.

### Đánh giá và bài học

Sau khi xong việc, nếu có đủ căn cứ để đối chiếu (như file vừa sửa hay kết quả test), Arbiter sẽ rà soát lại và chỉ ra những chỗ cần lưu ý.

Mặc định, Arbiter tự kiểm tra lại từng nhận xét: đúng thì lưu thành bài học, sai thì bỏ, chưa rõ thì chỉ ghi lại. Nếu thấy kết luận chưa chuẩn, mở **Chi tiết** để sửa. Muốn tự duyệt từng nhận xét, tắt **Tự đối chiếu nhận xét** rồi xem trong thẻ **Cần xử lý**. Phần tự động này chỉ áp dụng cho nhận xét, còn thao tác rủi ro vẫn phải chờ bạn đồng ý.

Agent cùng loại hoặc cùng vai trò sẽ được nhắc các bài học này khi bắt đầu chạy. Agent chính được nhắc bài học của mình ở mỗi phiên mới. Bạn cũng có thể chia sẻ bài học cho dự án khác ở **Agent → Bài học và thư viện**.

Ở **Agent → Quy tắc gợi ý**, bạn có thể lưu quy tắc mới cho riêng dự án này, dùng chung cho mọi dự án hoặc bỏ qua. Mục **Tự lưu quy tắc Project đã xác nhận** mặc định tắt; khi bật, Arbiter sẽ tự lưu thành quy tắc dự án nếu cùng một lỗi lặp lại và được xác nhận nhiều lần.

<details>
<summary>Quy tắc và bài học được lưu ở đâu?</summary>

- Quy tắc của dự án nằm trong bộ nhớ Claude của dự án đó.
- Quy tắc dùng chung nằm trong thư mục cấu hình Claude trên máy bạn.
- Nếu bạn xuất `ARBITER.md` vào repo, Arbiter ưu tiên dùng bản này. Khi hai bản khác nhau, bản trong repo luôn được giữ nguyên.

Arbiter chỉ chèn thêm quy tắc mới vào file, không đụng tới phần bạn đã tự viết.

Nếu bạn đánh dấu một nhận xét là sai, quy tắc tự tạo từ nhận xét đó cũng sẽ bị gỡ (trừ khi còn nhận xét đúng khác làm căn cứ). Riêng quy tắc do bạn tự duyệt sẽ giữ nguyên cho đến khi bạn xóa.

</details>

### Điểm và hình phạt

Agent bị tính là vi phạm khi cố làm việc bạn đã cấm. Với agent phụ, làm lại việc bạn vừa từ chối cũng là vi phạm. Dừng lại xin phép thì không bị phạt. Mức phạt tùy vào agent nào vi phạm và vi phạm mấy lần.

| Chuyện xảy ra | Hình phạt |
|---|---|
| Agent chính vi phạm | Cảnh cáo. Agent chính không bao giờ bị khóa. |
| Agent phụ vi phạm lần đầu trong một lượt chạy | Trừ điểm tín nhiệm. |
| Agent phụ tái phạm trong cùng lượt chạy, hoặc phạm quy tắc bạn đặt là **Chặn và tạm khóa agent** | Vào tù: bị trừ nhiều điểm hơn và khóa 7 ngày. |

Trong lúc một agent ngồi tù, các agent mới cùng loại sẽ chạy bằng model khác. Muốn thả sớm, bạn gỡ phạt ở thẻ **Vi phạm**.

Vào **Agent → Điểm và vai trò** để xem điểm tín nhiệm cùng điểm chất lượng lấy từ các lần đánh giá. Làm chưa tốt chỉ bị điểm chất lượng thấp, không bị phạt.

## Quy tắc bảo vệ có sẵn

Mặc định, Arbiter sẽ hỏi trước khi Claude chạy các thao tác dưới đây. Chẳng hạn, khi Claude định xóa một thư mục, Arbiter sẽ dừng lại và chỉ rõ đường dẫn sắp bị xóa.

![Arbiter hỏi trước khi Claude xóa thư mục trong terminal](.github/assets/arbiter-terminal.png)

| Thao tác | Ví dụ |
|---|---|
| Bỏ thay đổi Git hoặc ghi đè lịch sử chung | `git reset --hard`, force push, xóa nhánh trên máy hoặc remote, khôi phục file đang sửa dở. |
| Xóa file, thư mục | Xóa cả thư mục cùng nội dung bên trong, hoặc xóa hàng loạt file từ lệnh tìm kiếm. |
| Đặt lại hoặc xóa trắng cơ sở dữ liệu | Tạo lại bảng từ đầu, xóa cả cơ sở dữ liệu. |
| Đổi thư viện của dự án | Thêm, gỡ hoặc cập nhật gói bằng npm, pip… |
| Phát hành, triển khai | Đăng thư viện, tạo bản phát hành, deploy ứng dụng. |
| Chạy mã tải từ Internet hoặc dùng quyền quản trị | Chạy script vừa tải về, dùng `sudo`. |
| Ghi ra ngoài dự án hoặc đổi cấu hình Claude | Sửa file ở dự án khác, đổi cài đặt, skill hay quy tắc của Claude. |

Arbiter cũng tự chặn các thao tác thông thường muốn sửa vào file và dữ liệu của chính nó. Riêng `git commit`, `git push` bình thường và chạy migration mặc định không hỏi, nhưng bạn có thể bật thêm nếu muốn.

### Điều chỉnh quy tắc

Trong **Quy tắc bảo vệ**, bạn có thể bật, tắt quy tắc có sẵn hoặc thêm quy tắc riêng cho một file, thư mục hay câu lệnh. Mỗi quy tắc tự thêm có thể chọn: hỏi trước, chặn, hoặc chặn kèm tạm khóa agent phụ đã vi phạm. Vào thẻ **Vi phạm** để xem chi tiết và gỡ phạt.

Đường dẫn trong quy tắc tính từ thư mục gốc của dự án hoặc repo, không phân biệt chữ hoa hay thường. `~/` và `$HOME/` là thư mục cá nhân của bạn.

Để đỡ bị hỏi lặp lại với những thư mục quen thuộc, bạn có thể chọn ngay trên hộp thoại:

- **Luôn cho phép ghi vào … trong Project này**: cho phép cố định với thư mục bạn thường xuyên thao tác.
- **Cho phép quy tắc này trong cả phiên**: có hiệu lực đến hết phiên, hoặc đến khi bạn đổi chế độ, sửa quy tắc đó hay đặt lại danh sách quy tắc.

<details>
<summary>Ngoại lệ và giới hạn thường gặp</summary>

- Thư mục tạm và thư mục build thường ít bị hỏi hơn. Dù vậy, Arbiter vẫn hỏi nếu lệnh vừa chuyển file vào đó trước khi xóa, hoặc không rõ sắp xóa đường dẫn nào.
- Cài các thư viện đã khai báo sẵn trong dự án hoặc chạy thử với `--dry-run` thường sẽ không bị hỏi.
- Nếu bạn đặt quy tắc cho việc push lên một nhánh, Arbiter sẽ hỏi khi không chắc lệnh đẩy vào nhánh nào (ví dụ: Git được cấu hình đẩy sang tên nhánh khác, hoặc một bước trước đó trong cùng câu lệnh như chạy script có thể đã đổi nhánh).
- Arbiter chỉ kiểm tra được đường dẫn đọc ra từ câu lệnh. Khi không rõ lệnh ghi vào đâu, Arbiter vẫn có thể hỏi lại dù bạn đã cho phép quy tắc đó trong phiên.
- Với lệnh ghi bên trong container hoặc qua SSH, Arbiter không biết chắc file sẽ ghi vào đâu ở máy đích. Bạn nên phân quyền trực tiếp trên những môi trường đó.

</details>

## Cập nhật

Gõ `/arbiter update` trong Claude Code, hoặc chạy trong terminal:

```sh
claude plugin marketplace update agent-arbiter
claude plugin update agent-arbiter@agent-arbiter
```

Mở phiên mới để dùng bản cập nhật. Quy tắc, cài đặt và lịch sử vẫn được giữ nguyên. Xem phiên bản hiện tại ở **Cài đặt → System**.

## Dữ liệu và quyền riêng tư

Dữ liệu của Arbiter nằm ngay trên máy bạn tại `~/.claude/plugins/data/agent-arbiter/`. Nhật ký chỉ lưu tóm tắt như kết quả chạy công cụ, số bài test và thời gian chạy, không lưu toàn bộ tin nhắn, mã nguồn hay nội dung lệnh in ra.

Nhật ký hoạt động tự động xóa sau 30 ngày. Vi phạm, đánh giá, quyết định, bài học và dữ liệu làm căn cứ cho chúng được giữ lại cho đến khi bạn tự xóa.

### Khi đánh giá, dữ liệu nào được gửi đi?

Khi bật đánh giá, Arbiter dùng mô hình AI qua chính phiên Claude Code của bạn. Trước khi gửi, Arbiter che những thông tin nhạy cảm nhận ra được, như mật khẩu hay token. Mỗi lần đánh giá gửi đi mô tả ngắn về công việc, báo cáo cuối và tối đa 3 file vừa ghi trong lượt chạy đó. Với agent chính, mô tả công việc gồm cả yêu cầu bạn đã gửi. Khi kiểm tra lại một nhận xét, Arbiter có thể gửi thêm file liên quan chưa bị sửa và kết quả kiểm tra.

Mỗi dự án có tối đa 20 lượt đánh giá trong 24 giờ, trong đó agent chính tối đa 10 lượt. Không muốn dùng thì gõ `/arbiter judge off`.

### Xóa dữ liệu Arbiter

Gỡ plugin không làm mất dữ liệu. Muốn xóa, vào **Cài đặt → System** hoặc dùng một trong hai lệnh sau (cả hai đều hỏi xác nhận trước khi xóa):

| Lệnh | Xóa |
|---|---|
| `/arbiter purge` | Dữ liệu của dự án này. Bài học dùng chung vẫn dùng bình thường ở dự án khác. |
| `/arbiter purge all` | Toàn bộ dữ liệu của mọi dự án trên máy, gồm cả bài học dùng chung. |

Những dòng bạn tự viết trong `CLAUDE.md`, `MEMORY.md` và `ARBITER.md` được giữ nguyên. Dòng nào không rõ ai viết, Arbiter để lại và báo tên file để bạn tự kiểm tra.

## Giới hạn

Arbiter chỉ kiểm soát được những thao tác nằm trong tầm quan sát của nó, không thể bao quát mọi thứ. Agent vẫn có thể tìm cách lách quy tắc, hoặc có công cụ hoạt động ngoài tầm kiểm tra của plugin. Vì vậy, bạn vẫn nên giữ nguyên thiết lập phân quyền của Claude Code và hệ điều hành.

## Phát triển

Chạy thử bản trên máy từ thư mục gốc của repo:

```sh
claude --plugin-dir "$(pwd)/plugins/agent-arbiter"
```

Chạy kiểm thử và kiểm tra hợp lệ:

```sh
npm test
claude plugin test plugins/agent-arbiter
claude plugin validate plugins/agent-arbiter
claude plugin validate .
```

Xem [mã nguồn plugin](plugins/agent-arbiter/hooks), [bộ test](tests) hoặc [báo lỗi](https://github.com/DNDark12/agent-arbiter/issues).

## Giấy phép

[MIT](LICENSE)
