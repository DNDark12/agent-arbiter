<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="plugins/agent-arbiter/icon-dark.png">
    <img src="plugins/agent-arbiter/icon-light.png" alt="Logo Agent Arbiter" width="128" height="128">
  </picture>
</p>

# Agent Arbiter

[English](README.md)

Agent Arbiter mở một phiên tòa nhỏ ngay trong Claude Code. Bạn là người đặt luật, Arbiter là thẩm phán.

Agent muốn xóa thư mục hay force push thì phải xin phép bạn. Làm xong việc, agent được chấm điểm. Agent phụ phạm luật thì bị trừ điểm, tái phạm thì vào tù 7 ngày.

[![Trạng thái kiểm thử](https://github.com/DNDark12/agent-arbiter/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/DNDark12/agent-arbiter/actions/workflows/test.yml)

[Cài đặt](#cài-đặt) · [Sử dụng](#sử-dụng) · [Tính năng](#tính-năng) · [Quy tắc bảo vệ](#quy-tắc-bảo-vệ-có-sẵn) · [Cập nhật](#cập-nhật) · [Dữ liệu và quyền riêng tư](#dữ-liệu-và-quyền-riêng-tư)

![Bảng Arbiter và danh sách agent đang chạy trong Claude Desktop](.github/assets/arbiter-claude-desktop-vi.gif)

*Bảng Arbiter và tiến độ của các agent trong Claude Desktop.*

## Phiên tòa diễn ra thế nào?

| Giai đoạn | Cách hoạt động |
|---|---|
| **Luật** | Arbiter có sẵn luật cho những việc khó hoàn tác như xóa thư mục, xóa cơ sở dữ liệu, force push hay deploy. Bạn có thể đặt thêm luật cho từng file, thư mục hoặc câu lệnh. |
| **Xét xử** | Agent làm xong, Arbiter xem lại yêu cầu ban đầu, file đã sửa và kết quả test rồi chấm điểm. |
| **Hình phạt** | Agent phụ phạm luật lần đầu bị trừ điểm. Tái phạm trong cùng lượt chạy thì vào tù, tức là bị khóa 7 ngày. |
| **Án lệ** | Lỗi đã xác nhận được lưu thành bài học để nhắc các agent sau. |
| **Ân xá** | Bạn có thể gỡ phạt và thả agent bất cứ lúc nào. |

Nhật ký được lưu trên máy bạn. Tính năng đánh giá bật sẵn và có gửi một phần nội dung công việc cho model qua Claude Code. Để tắt, gõ `/arbiter judge off`. Xem thêm [dữ liệu nào được gửi đi](#khi-đánh-giá-dữ-liệu-nào-được-gửi-đi).

## Cài đặt

Bạn cần macOS/Linux với Claude Code từ 2.1.325 trở lên. Sửa file quy tắc đã có, chẳng hạn `ARBITER.md`, cần bản 2.1.333 trở lên. Bảng điều khiển trong Claude Desktop cần bản 2.1.352 trở lên.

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

Để thử, bạn bảo Claude xóa một thư mục không cần nữa. Hộp thoại xác nhận sẽ hiện ra như trong ảnh:

![Arbiter hỏi trước khi Claude xóa thư mục trong terminal](.github/assets/arbiter-terminal.png)

## Sử dụng

Gõ `/arbiter` để mở bảng. Trong Claude Desktop, bảng tự bật ngay khi bạn gõ xong mà không cần gửi, kể cả lúc Claude đang chạy. Nếu muốn dùng lệnh khác thì cứ gõ tiếp rồi gửi như bình thường, ví dụ `/arbiter off`.

Một số trình soạn thảo như VS Code, Zed hiện bản tóm tắt dạng chữ khi không có chỗ đặt bảng. Nếu bạn chạy `/arbiter` lúc Desktop đang kết nối với phiên, Claude có thể giữ yêu cầu và mở bảng sau khi kết nối. Nếu trình soạn thảo không mở được hộp thoại xác nhận, Arbiter sẽ chặn thao tác cần bạn duyệt. Khi đó, hãy chuyển sang Claude Desktop hoặc Claude Code trong terminal.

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
| **Enforce** (mặc định) | Áp dụng quy tắc (hỏi hoặc chặn) và ghi nhận vi phạm. |
| **Observe** | Ghi lại hoạt động nhưng không áp dụng quy tắc. Tính năng đánh giá vẫn chạy và gửi dữ liệu cho model. Để tắt, gõ `/arbiter judge off`. |
| **Off** | Ngừng hoạt động trong dự án này. |

### Các lệnh thường dùng

| Lệnh | Tác dụng |
|---|---|
| `/arbiter` | Mở bảng điều khiển, hoặc xem tóm tắt dạng chữ. |
| `/arbiter rules` | Mở mục Quy tắc bảo vệ. |
| `/arbiter rules text [page]` | Xem danh sách quy tắc dạng chữ (bỏ số trang để xem từ trang 1). |
| `/arbiter mode observe` | Chuyển sang Observe. Bật lại bằng `/arbiter mode enforce`. |
| `/arbiter docket [all]` | Xem các vi phạm mới nhất; thêm `all` để xem tất cả. |
| `/arbiter findings [page]` | Xem các lượt đánh giá, mới nhất trước. Thêm số trang để xem lượt cũ hơn. |
| `/arbiter reconsider` | Mở lại các lượt từ chối trong dự án và phiên hiện tại. Arbiter sẽ hỏi lại khi agent thử làm việc tương ứng. |
| `/arbiter off` | Tắt Arbiter trong dự án này. |
| `/arbiter update` | Cập nhật plugin từ marketplace. |
| `/arbiter help commands` | Xem các lệnh dạng chữ khác. |

## Tính năng

### Thanh trạng thái

Thanh phía trên ô nhập hiện tiến độ agent và các lệnh chạy nền. Dùng `/arbiter status` để xem tóm tắt hoạt động và tình trạng bản ghi của dự án.

Trên Claude Desktop, footer ưu tiên yêu cầu cấp quyền, rồi đến agent bị chặn, các mục chờ khác, chế độ hiện tại và tốc độ token. Desktop cắt phần cuối khi thiếu chỗ. Mục ưu tiên thấp hơn có thể hiện ngay khi mục phía trước được xử lý. Bấm vào yêu cầu cấp quyền hoặc mục chờ để mở Hộp thư, hoặc bấm vào số agent bị chặn để xem vi phạm đang hiệu lực. Bấm vào chế độ để mở Cài đặt dự án, hoặc tốc độ token để mở Cài đặt chung. Khi Desktop mở lại một cuộc trò chuyện đang ở trạng thái nghỉ, footer hiện sau khi Claude khởi động phiên Code.

Khi mở danh sách Agent hoặc Việc của phiên, các dòng trượt khi việc bắt đầu hoặc kết thúc. Dòng mới và chiều cao khung chuyển động cùng lúc, kể cả khi Claude tạo nhiều việc một lượt. Trên Desktop, việc mới tự mở danh sách Việc của phiên đang thu gọn. Cả hai danh sách đều trượt ra khi mở và trượt vào khi đóng, bấm lại giữa chừng thì đổi chiều ngay. Việc của phiên ưu tiên việc đang làm, rồi đến việc thất bại, chưa làm và đã kết thúc.

Bấm **×** để ẩn thanh hoặc chọn **Hiện thanh trạng thái** trong `/arbiter` để mở lại. Muốn xem danh sách đầu việc của Claude, bật **Việc của phiên** trong **Cài đặt → Project**.

### Lịch sử phiên

Vào **Agent → Lịch sử phiên** để xem Claude đã gọi những agent nào và từng agent dùng công cụ gì. Lịch sử có số lượt thành công, lỗi hoặc bị chặn, và trạng thái của các tác vụ chạy nền. Với lệnh shell, Arbiter chỉ hiện tên chương trình, không hiện cả dòng lệnh. Lượt mới nhất nằm trên cùng.

Phần lịch sử kiểm tra gồm các lượt chạy test, lint, kiểm tra kiểu và build. Nếu lượt kiểm tra nằm trong một lệnh dài, mã thoát là của cả dòng lệnh. Khi các phần nối với nhau bằng `&&` và cả dòng thành công, lượt kiểm tra được ghi là **Đạt**. Trường hợp khác, Lịch sử hiện số test mà công cụ đã in ra, và chỉ ghi là đạt khi phần còn lại của kết quả không cho thấy điều ngược lại. Lượt kiểm tra đứng cuối lấy kết quả của cả dòng lệnh. Với lint, kiểm tra kiểu và build, Lịch sử đọc dòng kết luận của những công cụ đã biết, như ESLint hay TypeScript, và để là chưa rõ khi một lệnh khác trong dòng cũng có thể đã in ra dòng đó. Những lượt cùng loại không để lại kết quả được gộp thành một dòng.

Mỗi lượt chạy hiện tên công việc và loại agent. Arbiter không lưu toàn bộ prompt hay câu trả lời của agent. Nếu cần, bạn xem trong Claude Code.

### Đánh giá và bài học

Khi agent làm xong, Arbiter xem lại công việc và nêu những chỗ có vấn đề. Arbiter chỉ đánh giá khi có căn cứ, ví dụ file đã sửa hoặc kết quả test.

Mặc định, Arbiter kiểm tra lại từng nhận xét. Nhận xét đúng được lưu thành bài học, nhận xét sai bị bỏ. Nếu chưa kết luận được, Arbiter chỉ ghi lại. Bạn có thể sửa kết luận trong **Chi tiết**.

Nếu muốn tự duyệt nhận xét, tắt **Tự đối chiếu nhận xét** rồi xem trong thẻ **Cần xử lý**. Cài đặt này không ảnh hưởng đến việc hỏi trước khi chạy thao tác rủi ro.

Agent cùng loại hoặc cùng vai trò nhận các bài học này khi bắt đầu chạy. Agent chính nhận bài học của mình ở mỗi phiên mới. Bạn cũng có thể chia sẻ bài học cho dự án khác ở **Agent → Bài học và thư viện**.

Ở **Agent → Quy tắc gợi ý**, bạn có thể lưu quy tắc mới cho riêng dự án này, dùng chung cho mọi dự án hoặc bỏ qua. Mục **Tự lưu quy tắc Project đã xác nhận** mặc định tắt. Khi bật, Arbiter lưu một quy tắc dự án sau khi cùng một lỗi được xác nhận ở nhiều lượt chạy. Nếu repo đã có `ARBITER.md`, quy tắc mới vẫn phải chờ bạn duyệt.

<details>
<summary>Quy tắc và bài học được lưu ở đâu?</summary>

- Quy tắc của dự án nằm trong bộ nhớ Claude của dự án đó.
- Quy tắc dùng chung nằm trong thư mục cấu hình Claude trên máy bạn.
- Nếu bạn xuất `ARBITER.md` vào repo, Arbiter ưu tiên dùng bản này. Khi hai bản khác nhau, bản trong repo luôn được giữ nguyên.

Arbiter chỉ chèn thêm quy tắc mới vào file, không đụng tới phần bạn đã tự viết.

Nếu bạn đánh dấu một nhận xét là sai, quy tắc tự tạo từ nhận xét đó cũng sẽ bị gỡ (trừ khi còn nhận xét đúng khác làm căn cứ). Riêng quy tắc do bạn tự duyệt sẽ giữ nguyên cho đến khi bạn xóa.

</details>

### Điểm và hình phạt

Agent phạm luật khi định làm việc bạn đã cấm. Với agent phụ, làm lại việc bạn vừa từ chối cũng là phạm luật. Dừng lại xin phép thì không sao.

| Tội | Hình phạt |
|---|---|
| Agent chính phạm luật | Cảnh cáo, không phải vào tù. |
| Agent phụ phạm luật lần đầu trong một lượt chạy | Trừ điểm tín nhiệm. |
| Agent phụ tái phạm trong cùng lượt chạy sau khi Arbiter đã trả cảnh báo, hoặc phạm luật bạn đặt là **Chặn và tạm khóa agent** | Trừ nhiều điểm hơn và vào tù 7 ngày. |

Khi một agent đang bị khóa, agent mới cùng loại sẽ chạy bằng model khác. Nếu mọi model đều đã bị khóa, hoặc Arbiter không biết agent bị khóa dùng model nào, loại agent này sẽ không khởi chạy được. Muốn ân xá, bạn gỡ phạt ở thẻ **Vi phạm**.

Vào **Agent → Điểm và vai trò** để xem điểm tín nhiệm cùng điểm chất lượng lấy từ các lần đánh giá. Điểm chất lượng thấp không khiến agent bị phạt.

## Quy tắc bảo vệ có sẵn

Mặc định, Arbiter sẽ hỏi trước khi Claude thực hiện các thao tác dưới đây.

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

Đường dẫn trong quy tắc tính từ thư mục gốc của dự án hoặc repo, không phân biệt chữ hoa hay thường. `~/` và `$HOME/` là thư mục cá nhân của bạn. Chỉ dùng được ký tự đại diện `*` và `**`; với kiểu `{a,b}` hoặc `?` của shell, hãy tạo mỗi đường dẫn một quy tắc. Quy tắc cấm xóa một thư mục áp dụng cho cả nội dung bên trong. Quy tắc về ghi file chỉ áp dụng cho nội dung thư mục khi đường dẫn kết thúc bằng `/**`.

Để không bị hỏi lại nhiều lần, bạn có thể chọn trên hộp thoại xác nhận:

- **Luôn cho phép ghi vào … trong Project này**: dùng cho thư mục bạn thường xuyên ghi vào.
- **Cho phép quy tắc này trong cả phiên**: có hiệu lực đến hết phiên, hoặc đến khi bạn đổi chế độ, sửa quy tắc đó hay đặt lại danh sách quy tắc.

Với cài đặt Claude và các file được bảo vệ, lựa chọn cho phép trong phiên chỉ áp dụng cho những file cụ thể được hiển thị. Nếu thư mục hoặc kết quả tìm kiếm quyết định file nào bị tác động, lựa chọn chỉ có hiệu lực cho lần gọi hiện tại. Lệnh định dạng chạy trên cả dự án, như `prettier --write .`, và bản vá do Git tạo từ chính repo, như `git diff | git apply -R`, chỉ bị hỏi khi có quy tắc của bạn áp dụng cho file mà lệnh có thể sửa. Với các bản vá khác, kể cả email mà `git am` áp dụng, Arbiter đọc xem bản vá sửa file nào và sẽ hỏi nếu không đọc được.

<details>
<summary>Ngoại lệ và giới hạn thường gặp</summary>

- Thư mục tạm và thư mục build thường ít bị hỏi hơn. Dù vậy, Arbiter vẫn hỏi nếu lệnh vừa chuyển file vào đó trước khi xóa, hoặc không rõ sắp xóa đường dẫn nào.
- Cài các thư viện đã khai báo sẵn trong dự án hoặc chạy thử với `--dry-run` thường sẽ không bị hỏi.
- Nếu bạn đặt quy tắc cho việc push lên một nhánh, Arbiter sẽ hỏi khi không chắc lệnh đẩy vào nhánh nào (ví dụ: Git được cấu hình đẩy sang tên nhánh khác, hoặc một bước trước đó trong cùng câu lệnh như chạy script có thể đã đổi nhánh).
- Với quy tắc cho thẻ Git, như `refs/tags/prod-*`, Arbiter đối chiếu các thẻ có trong repo khi lệnh đẩy toàn bộ thẻ. Arbiter không xem remote đã có thẻ nào.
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

Dữ liệu của Arbiter được lưu trên máy bạn tại `~/.claude/plugins/data/agent-arbiter/`. Nhật ký chỉ lưu tóm tắt như kết quả chạy công cụ, số bài test và thời gian chạy, không lưu toàn bộ tin nhắn, mã nguồn hay nội dung lệnh in ra.

Nhật ký hoạt động tự động xóa sau 30 ngày. Vi phạm, đánh giá, quyết định, bài học và dữ liệu làm căn cứ cho chúng được giữ lại cho đến khi bạn tự xóa.

### Khi đánh giá, dữ liệu nào được gửi đi?

Việc đánh giá dùng model qua chính phiên Claude Code của bạn. Mỗi lần, Arbiter gửi:

- Trích đoạn yêu cầu đã giao cho agent. Với agent chính, đó là tin nhắn của bạn.
- Trích đoạn báo cáo cuối của agent.
- Danh sách công cụ đã gọi, kèm đối tượng và kết quả, cùng các vi phạm nếu có.
- Trích đoạn của tối đa 3 file agent vừa ghi.

Khi kiểm tra lại một nhận xét, Arbiter gửi thêm kết quả kiểm tra đã ghi nhận và trích đoạn các file của lượt chạy đó, nếu từ đó đến nay chưa bị sửa.

Arbiter bỏ qua các file bí mật thường gặp như `.env` và che những thông tin nhạy cảm nhận ra được, như mật khẩu hay token.

Mỗi dự án có tối đa 20 lượt đánh giá trong 24 giờ, trong đó agent chính tối đa 10 lượt. Không muốn dùng thì gõ `/arbiter judge off`.

### Xóa dữ liệu Arbiter

Gỡ plugin không làm mất dữ liệu. Muốn xóa, vào **Cài đặt → System** hoặc dùng một trong hai lệnh sau (cả hai đều hỏi xác nhận trước khi xóa):

| Lệnh | Xóa |
|---|---|
| `/arbiter purge` | Dữ liệu của dự án này. Bài học dùng chung vẫn dùng bình thường ở dự án khác. Nếu Arbiter hoặc phần đánh giá đang tắt ở đây thì vẫn tắt. |
| `/arbiter purge all` | Dữ liệu Arbiter của các dự án được tìm thấy trước khi bắt đầu xóa, gồm cả bài học dùng chung. Dự án nào đang tắt Arbiter hoặc phần đánh giá thì vẫn tắt. Dự án xuất hiện trong lúc xóa giữ nguyên dữ liệu. |

Những dòng bạn tự viết trong `CLAUDE.md`, `MEMORY.md` và `ARBITER.md` được giữ nguyên. Dòng nào không rõ ai viết, Arbiter để lại và báo tên file để bạn tự kiểm tra.

## Giới hạn

Arbiter không phát hiện được mọi thao tác. Agent có thể tìm cách lách quy tắc, và một số công cụ chạy ngoài phạm vi plugin kiểm tra được. Bạn vẫn nên giữ thiết lập phân quyền của Claude Code và hệ điều hành.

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
