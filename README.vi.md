<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="plugins/agent-arbiter/icon-dark.png">
    <img src="plugins/agent-arbiter/icon-light.png" alt="Logo Agent Arbiter" width="128" height="128">
  </picture>
</p>

# Agent Arbiter

[English](README.md)

Agent Arbiter là plugin miễn phí cho Claude Code, giúp hỏi ý kiến bạn trước khi Claude thực hiện những thao tác rủi ro như xóa thư mục hay xóa trắng cơ sở dữ liệu. Bạn cũng có thể đặt quy tắc riêng cho từng dự án, theo dõi tiến độ của Claude và xem lại mọi việc đã diễn ra sau khi tác vụ kết thúc.

[![Trạng thái kiểm thử](https://github.com/DNDark12/agent-arbiter/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/DNDark12/agent-arbiter/actions/workflows/test.yml)

[Cài đặt](#cài-đặt) · [Sử dụng](#sử-dụng) · [Quy tắc bảo vệ](#quy-tắc-bảo-vệ-có-sẵn) · [Cập nhật](#cập-nhật) · [Dữ liệu và quyền riêng tư](#dữ-liệu-và-quyền-riêng-tư)

![Bảng Arbiter và danh sách agent đang chạy trong Claude Desktop](.github/assets/arbiter-claude-desktop-vi.gif)

*Bảng Arbiter cùng danh sách tiến độ các agent đang chạy trong Claude Desktop.*

## Cài đặt

Bạn cần macOS hoặc Linux và Claude Code từ phiên bản **2.1.325** trở lên. Nếu muốn dùng bảng điều khiển trong Claude Desktop, hãy cập nhật lên bản **2.1.352** trở lên (đã được kiểm thử ổn định từ bản này). Máy của bạn đã có sẵn mọi công cụ cần thiết, và plugin dùng luôn tài khoản Claude Code bạn đang đăng nhập.

Trong một phiên Claude Code, hãy chạy lệnh đầu tiên và chờ xong hẳn rồi mới chạy lệnh thứ hai:

```text
/plugin marketplace add DNDark12/agent-arbiter
/plugin install agent-arbiter@agent-arbiter
```

Khi được hỏi, hãy chọn nơi bạn muốn bật plugin. Sau đó mở một phiên mới và gõ `/arbiter` để bắt đầu.

<details>
<summary>Cài từ terminal hoặc Claude Desktop</summary>

**Từ terminal:** chạy lần lượt hai lệnh sau:

```sh
claude plugin marketplace add DNDark12/agent-arbiter
claude plugin install agent-arbiter@agent-arbiter
```

**Từ Claude Desktop:** vào **Code → Plugins**, chọn **Add marketplace**, nhập `DNDark12/agent-arbiter`, rồi nhấn **Add plugin** ở mục Agent Arbiter.

</details>

## Sử dụng

Gõ `/arbiter` để mở bảng. Trong Claude Desktop, bảng sẽ tự bật ngay khi bạn gõ xong `/arbiter` vào ô nhập — kể cả lúc Claude đang làm việc — mà không gửi tin nhắn nào vào khung chat. Nếu muốn dùng lệnh khác, bạn cứ gõ tiếp rồi gửi như bình thường, ví dụ `/arbiter off`.

Ở một số trình soạn thảo như Zed chưa có chỗ hiển thị bảng, Arbiter sẽ hiện phần tóm tắt bằng chữ. Nếu trình soạn thảo cũng không mở được hộp thoại hỏi xác nhận, Arbiter sẽ tự động chặn những thao tác cần bạn duyệt. Khi gặp trường hợp này, bạn hãy dùng Claude Desktop hoặc Claude Code trong terminal để duyệt nhé.

| Thẻ | Bạn có thể làm gì? |
|---|---|
| **Cần xử lý** | Xem những việc đang chờ bạn quyết định, gồm các thao tác cần duyệt và nhận xét đang chờ phản hồi. |
| **Quy tắc bảo vệ** | Bật, tắt quy tắc có sẵn hoặc tự thêm quy tắc cho từng file, thư mục hay câu lệnh. |
| **Agent** | Xem điểm số, lịch sử làm việc, các nhận xét và quy tắc gợi ý. |
| **Vi phạm** | Xem quy tắc nào đã bị vi phạm và gỡ phạt khi thấy phù hợp. |
| **Cài đặt** | Chọn cách hoạt động cho riêng dự án này hoặc mọi dự án, đổi ngôn ngữ, cập nhật và quản lý dữ liệu. |

Chọn **Phiên này** hoặc **Dự án** để thu gọn hay mở rộng phạm vi theo dõi. Trong Claude Desktop, bật **Tự mở ở phiên mới** nếu bạn muốn bảng tự hiện mỗi khi mở phiên mới trong dự án đó. Bạn có thể chuyển đổi giữa tiếng Anh và tiếng Việt tại **Cài đặt → Global**.

### Chế độ

Đổi chế độ hoạt động tại **Cài đặt → Project**.

| Chế độ | Arbiter sẽ làm gì? |
|---|---|
| **Đang bảo vệ** *(mặc định)* | Áp dụng các quy tắc của bạn và ghi lại vi phạm. |
| **Chỉ ghi nhận** | Chỉ ghi lại hoạt động để bạn xem trước khi quyết định bật bảo vệ, không hỏi hay chặn gì. |
| **Tắt** | Tạm ngừng hoạt động trong dự án hiện tại. |

### Các lệnh thường dùng

| Lệnh | Tác dụng |
|---|---|
| `/arbiter` | Mở bảng điều khiển, hoặc xem tóm tắt bằng chữ. |
| `/arbiter rules` | Mở nhanh mục Quy tắc bảo vệ. |
| `/arbiter rules text [page]` | Xem danh sách quy tắc dạng chữ (bỏ qua số trang để bắt đầu từ trang 1). |
| `/arbiter mode observe` | Chuyển dự án sang chế độ Chỉ ghi nhận. Dùng `/arbiter mode enforce` để bật bảo vệ lại. |
| `/arbiter off` | Tắt Arbiter trong dự án này. |
| `/arbiter update` | Cập nhật plugin từ marketplace. |
| `/arbiter help commands` | Xem danh sách các lệnh dạng chữ khác. |

## Tính năng

### Thanh trạng thái

Thanh trạng thái nằm ngay phía trên ô nhập cho bạn biết nhanh việc nào đang chờ duyệt và việc nào đang chạy. Bấm mở danh sách để xem kỹ hơn: mỗi agent hiện kèm tên công việc được giao, còn mỗi lệnh chạy nền hiện kèm mô tả và thời gian chạy. Khi Claude báo lệnh đã xong, gặp lỗi hoặc bị dừng, mục đó sẽ tự biến mất.

Nếu muốn theo dõi thêm danh sách đầu việc, hãy bật **Việc của phiên** trong **Cài đặt → Project**. Khi phiên kết thúc, bạn vẫn có thể xem lại danh sách này trong **Lịch sử phiên**.

### Lịch sử phiên

Vào **Agent → Lịch sử phiên** để xem Claude đã gọi những agent nào và từng agent đã dùng công cụ gì. Bạn sẽ thấy rõ bao nhiêu lượt thành công, lỗi hay bị chặn, cũng như các tác vụ chạy nền đã hoàn tất, lỗi hay bị dừng. Với các lệnh shell, Arbiter hiển thị tên chương trình nhận diện được thay vì cả câu lệnh dài. Lượt mới nhất luôn nằm trên cùng.

Mỗi lượt chạy được đặt theo tên công việc kèm loại agent bên cạnh. Arbiter chỉ lưu tên việc này chứ không lưu toàn bộ yêu cầu hay câu trả lời của agent — khi cần đọc chi tiết, bạn chỉ cần xem trực tiếp trong Claude Code.

### Đánh giá và bài học

Khi một việc làm xong và có căn cứ rõ ràng để đối chiếu (như file vừa sửa hoặc kết quả test), Arbiter có thể giúp bạn xem lại và chỉ ra những điểm cần chú ý. Các nhận xét được xác nhận là đúng sẽ trở thành bài học cho những lần sau.

Nếu thấy nhận xét chưa chuẩn, bạn chỉ cần mở **Chi tiết** để sửa lại. Còn nếu muốn tự tay duyệt từng nhận xét một, hãy tắt **Tự đối chiếu nhận xét** rồi xem trong thẻ **Cần xử lý**.

Tại **Agent → Quy tắc gợi ý**, Arbiter cũng đề xuất thêm quy tắc mới — bạn có thể lưu cho dự án này, dùng chung cho mọi dự án hoặc bỏ qua. Tùy chọn **Tự lưu quy tắc Project đã xác nhận** mặc định đang tắt; nếu bật lên, Arbiter sẽ tự lưu thành quy tắc dự án khi cùng một lỗi được xác nhận qua nhiều lượt chạy.

<details>
<summary>Quy tắc và bài học được lưu ở đâu?</summary>

- **Quy tắc của dự án** nằm trong bộ nhớ Claude của riêng dự án đó.
- **Quy tắc dùng chung** nằm trong thư mục cấu hình Claude trên máy bạn.
- Nếu bạn xuất file `ARBITER.md` vào repo, Arbiter sẽ ưu tiên dùng bản này. Arbiter chỉ thêm quy tắc mới bên cạnh nội dung bạn đã viết và luôn giữ nguyên bản trong repo nếu hai bản có sự khác biệt.

Khi bạn đánh dấu một nhận xét là sai, Arbiter sẽ tự gỡ quy tắc được tạo tự động từ nhận xét đó (trừ khi vẫn còn nhận xét đúng khác làm căn cứ). Riêng những quy tắc do bạn tự duyệt sẽ luôn được giữ cho tới khi bạn xóa.

</details>

## Quy tắc bảo vệ có sẵn

Mặc định, Arbiter sẽ dừng lại hỏi ý kiến bạn trước những thao tác dưới đây. Chẳng hạn, khi Claude định xóa một thư mục, Arbiter sẽ tạm dừng và chỉ rõ đường dẫn thư mục sắp bị xóa để bạn kiểm tra.

![Arbiter hỏi trước khi Claude xóa thư mục trong terminal](.github/assets/arbiter-terminal.png)

| Thao tác | Ví dụ |
|---|---|
| Bỏ thay đổi trong Git hoặc ghi đè lịch sử chung | `git reset --hard`, force push, xóa nhánh trên máy hoặc trên remote, khôi phục file đang sửa dở chưa commit. |
| Xóa file hoặc thư mục | Xóa cả thư mục cùng nội dung bên trong, hoặc xóa hàng loạt file từ lệnh tìm kiếm. |
| Xóa trắng hoặc đặt lại cơ sở dữ liệu | Tạo lại bảng từ đầu hoặc xóa cả cơ sở dữ liệu. |
| Thay đổi thư viện của dự án | Thêm, gỡ hoặc cập nhật gói bằng các công cụ như `npm`, `pip`… |
| Phát hành hoặc triển khai | Đăng thư viện, tạo bản phát hành (release) hoặc deploy ứng dụng. |
| Chạy mã tải từ Internet hoặc dùng quyền quản trị | Chạy script vừa tải về từ mạng, hoặc dùng `sudo`. |
| Ghi ra ngoài dự án hoặc đổi cấu hình Claude | Sửa file ở dự án khác, hoặc đổi cài đặt, skill hay quy tắc của Claude. |

Arbiter cũng tự chặn các thao tác thông thường muốn sửa vào file và dữ liệu của chính nó. Riêng `git commit`, `git push` bình thường và chạy migration mặc định không hỏi — bạn có thể bật thêm bất cứ lúc nào nếu muốn kiểm soát kỹ hơn.

### Tùy chỉnh quy tắc bảo vệ

Trong thẻ **Quy tắc bảo vệ**, bạn có thể bật, tắt quy tắc có sẵn hoặc thêm quy tắc riêng cho một file, thư mục hay câu lệnh cụ thể. Mỗi quy tắc tự tạo có thể chọn: **hỏi trước**, **chặn**, hoặc **chặn kèm tạm khóa agent phụ đã vi phạm**. Đường dẫn trong quy tắc không phân biệt chữ hoa, chữ thường và tính từ thư mục gốc của dự án hoặc repo; `~/` và `$HOME/` đại diện cho thư mục cá nhân của bạn. Nếu có vi phạm xảy ra, hãy mở thẻ **Vi phạm** để xem chi tiết và gỡ phạt khi cần.

Để đỡ bị hỏi đi hỏi lại với những thư mục bạn hay làm việc, hãy chọn ngay trên hộp thoại xác nhận:

- **Luôn cho phép ghi vào … trong Project này:** cho phép cố định với thư mục quen thuộc trong dự án.
- **Cho phép quy tắc này trong cả phiên:** có hiệu lực đến hết phiên hiện tại, hoặc cho tới khi bạn đổi chế độ dự án, sửa quy tắc đó hay đặt lại danh sách quy tắc.

<details>
<summary>Khi nào Arbiter hỏi ít hơn hoặc kỹ hơn?</summary>

- **Thư mục tạm và thư mục build** thường ít bị hỏi hơn. Tuy nhiên, Arbiter vẫn sẽ hỏi nếu lệnh vừa chuyển file vào đó trước khi xóa, hoặc không xác định rõ đường dẫn nào sắp bị xóa.
- **Cài đặt thư viện đã khai báo** trong dự án và các lệnh chạy thử với `--dry-run` được hỗ trợ thường sẽ đi qua mà không cần hỏi.
- **Khi có quy tắc riêng cho việc push lên nhánh:** Arbiter sẽ hỏi nếu không chắc lệnh sẽ push vào đâu — ví dụ khi Git được cấu hình đẩy nhánh sang tên khác, hoặc một bước trước đó trong cùng câu lệnh (như chạy script) có thể đã chuyển nhánh.
- **Khi đích ghi chưa rõ ràng:** Arbiter kiểm tra những đường dẫn đọc được từ câu lệnh, nên vẫn có thể hỏi lại nếu chưa chắc lệnh ghi vào đâu, kể cả khi bạn đã cho phép quy tắc đó trong phiên.
- **Bên trong container hoặc qua SSH:** Arbiter vẫn kiểm tra được các lệnh quen thuộc nhưng không biết chính xác file sẽ ghi vào đâu ở máy đích, vì vậy bạn hãy thiết lập phân quyền trực tiếp trên môi trường đó nhé.

</details>

## Cập nhật

Gõ `/arbiter update` ngay trong Claude Code, hoặc chạy hai lệnh sau trong terminal:

```sh
claude plugin marketplace update agent-arbiter
claude plugin update agent-arbiter@agent-arbiter
```

Sau đó mở một phiên mới để bắt đầu dùng bản mới. Mọi quy tắc, cài đặt và lịch sử của bạn đều được giữ nguyên. Xem phiên bản hiện tại tại **Cài đặt → System**.

## Dữ liệu và quyền riêng tư

Dữ liệu của Arbiter được lưu ngay trên máy bạn tại `~/.claude/plugins/data/agent-arbiter/`. Nhật ký cục bộ chỉ lưu phần tóm tắt như kết quả chạy công cụ, số bài test và mốc thời gian — không lưu toàn bộ yêu cầu, mã nguồn hay nội dung lệnh in ra.

Nhật ký hoạt động thường ngày sẽ tự động dọn sau **30 ngày**. Riêng các vi phạm, đánh giá, quyết định, bài học và dữ liệu làm căn cứ cho chúng sẽ được giữ lại cho đến khi bạn tự xóa.

### Khi đánh giá, dữ liệu nào được gửi đi?

Khi bạn bật tính năng đánh giá, Arbiter dùng mô hình AI thông qua chính phiên Claude Code của bạn. Trước khi gửi, Arbiter che những thông tin nhạy cảm nhận ra được, như mật khẩu hay token. Dữ liệu gửi đi gồm: mô tả ngắn về công việc, báo cáo kết quả cuối và tối đa **3 file** vừa được ghi trong lượt chạy đó (với agent chính, mô tả công việc gồm cả yêu cầu bạn đã gửi). Khi kiểm tra lại một nhận xét, Arbiter có thể gửi thêm các file liên quan chưa bị sửa và kết quả kiểm tra.

Mỗi dự án có hạn mức tối đa **20 lượt đánh giá trong 24 giờ**, trong đó tối đa **10 lượt** cho agent chính. Nếu không muốn dùng tính năng này cho dự án hiện tại, bạn chỉ cần gõ `/arbiter judge off`.

### Xóa dữ liệu Arbiter

Gỡ plugin sẽ không làm mất dữ liệu cũ. Khi muốn dọn sạch, hãy vào **Cài đặt → System** hoặc dùng một trong hai lệnh dưới đây (cả hai đều hỏi xác nhận trước khi xóa):

| Lệnh | Dữ liệu sẽ bị xóa |
|---|---|
| `/arbiter purge` | Dữ liệu Arbiter của dự án hiện tại. Các bài học dùng chung vẫn dùng bình thường ở dự án khác. |
| `/arbiter purge all` | Toàn bộ dữ liệu Arbiter của mọi dự án trên máy, bao gồm cả bài học dùng chung. |

Trong quá trình dọn dẹp, Arbiter giữ nguyên các dòng bạn tự viết trong những file như `CLAUDE.md`, `MEMORY.md` và `ARBITER.md`. Nếu gặp dòng không rõ do ai viết, Arbiter sẽ để nguyên và báo tên file để bạn tự xem lại.

## Giới hạn

Arbiter giúp bạn phát hiện sai sót với những thao tác mà nó quan sát được, nhưng không thay thế hoàn toàn các lớp bảo mật sẵn có. Hãy vẫn giữ nguyên thiết lập phân quyền của Claude Code và hệ điều hành, phòng trường hợp agent tìm cách lách quy tắc hoặc có công cụ hoạt động ngoài tầm kiểm soát của Arbiter.

## Phát triển

Từ thư mục gốc của repo, bạn có thể chạy thử bản trên máy bằng lệnh:

```sh
claude --plugin-dir "$(pwd)/plugins/agent-arbiter"
```

Chạy bộ kiểm thử và kiểm tra hợp lệ:

```sh
npm test
claude plugin test plugins/agent-arbiter
claude plugin validate plugins/agent-arbiter
claude plugin validate .
```

Xem [mã nguồn plugin](plugins/agent-arbiter/hooks), [bộ test Node](tests) hoặc [báo lỗi tại đây](https://github.com/DNDark12/agent-arbiter/issues).

## Giấy phép

[MIT](LICENSE)
