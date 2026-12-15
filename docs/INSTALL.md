# Install guide / Kurulum rehberi

**English** · [Türkçe](#türkçe)

This is the step-by-step guide to run **authorize-everything** from a local copy. **v0.1 installs from a local copy only.** The plugin is not published, and the built files (`dist/`) are not stored in the repository, so you build them yourself (step 2). Installing with `npm` or `npx` is a plan for v0.2; the package is marked `private` on purpose so it cannot be published to npm by accident. Everything below was written for Windows first; macOS and Linux notes are marked as **not tested yet**.

---

## English

### 1. What you need

| Need | Check with | Notes |
|---|---|---|
| Node.js **22.19 or newer** | `node --version` | Node 20 is not supported (the HTTP client needs 22.19). Developed on Node 24; CI runs 22 and 24. Install from [nodejs.org](https://nodejs.org), `winget install OpenJS.NodeJS.LTS` (Windows) or `brew install node` (macOS). |
| npm | `npm --version` | Comes with Node. |
| Git | `git --version` | Only to clone the repository. You can also download the folder as a zip. |
| Claude Code | `claude --version` | The write guard uses a hook setting (`onFailure: block`) that needs **2.1.295 or newer**. |
| A working OS keychain | `node dist/cli.js doctor` (after step 2) | Windows Credential Manager, macOS Keychain, or Linux Secret Service. See [the OS table](#5-windows-macos-and-linux). |
| A browser | | The setup page opens on `127.0.0.1` (your own computer). |

You also need your own key or developer app at the provider (for example a Meta system user token). The plugin never signs in for you and never asks for your account password.

### 2. Get the code and build it

```sh
git clone <repository-address> authorize-everything
cd authorize-everything
npm install
npm run build
node dist/cli.js doctor
```

- `npm install` downloads the dependencies. (`npm ci` installs exactly the versions in `package-lock.json`; use it if you want a reproducible install.)
- `npm run build` creates the `dist/` folder. **The plugin does not work without it**, because the gateway and the safety hook run from `dist/`.
- `doctor` checks Node, the keychain and every recipe. Every line should say `ok` (a `warn` explains itself). Add `--online` later to make one read-only test call for each saved connection.

### 3. Load the plugin into Claude Code

From the folder where you normally work (or any folder), start Claude Code with the plugin folder:

```sh
claude --plugin-dir /path/to/authorize-everything
```

You can also start Claude Code inside the plugin folder and write `claude --plugin-dir .`; both work.

`--plugin-dir` loads the plugin for that session only. Nothing is installed globally and nothing is added to your Claude Code settings. Type `/authorize-everything:` and four skills appear: `connect`, `keys`, `permissions-audit`, `disconnect`. Claude Code puts the plugin name in front of every plugin skill, so the full names are `/authorize-everything:connect` and so on.

### 4. Connect your first app

1. In Claude Code:

   ```
   /authorize-everything:connect meta-instagram
   ```

   It first looks for an official connector (public registries, shown as unverified hints). If it finds some it asks *"Connect with this plugin anyway?"*. Answer yourself.
2. It prints an address on `127.0.0.1` and opens it. Type your key **on that page, never in the chat**. The page has four screens:

   | Screen | What you do |
   |---|---|
   | **connect.** | Pick how you sign in (for example "System user token" or "Facebook Login"). |
   | **permissions.** | Tick only what you need. Write permissions are off by default and marked "High risk". |
   | **key.** | Follow the numbered steps, paste the key, tick "I checked these hosts", press **Save and test**. For a sign-in method the button says **Continue to sign in**; the provider's own page opens and **you** press Allow there. |
   | **connected.** | Shows the test call, whether write access is on, and when the key expires. |

   ![Screen 1: connect](images/connect-wizard.png)
   ![Screen 2: permissions](images/wizard-permissions.png)
   ![Screen 3: key](images/wizard-key.png)
   ![Screen 4: connected (sample data)](images/wizard-connected.png)

   The key goes straight into your keychain. The page lives for 10 minutes, then closes by itself and saves nothing.
3. Check that it is saved:

   ```
   /authorize-everything:keys
   ```

   You see each connection with a masked key, its permissions, whether write access is on, and when it expires. Without Claude Code: `node dist/cli.js keys`.
4. Ask Claude something read-only, for example "list my latest Instagram posts". Claude Code asks before every change.

A second account for the same app: add `--profile <name>`, for example `/authorize-everything:connect meta-instagram --profile client-a`.

### 5. Windows, macOS and Linux

| | Windows 11 | macOS | Linux |
|---|---|---|---|
| Tested | **Yes** | Not tested yet | Not tested yet |
| Where keys go | Windows Credential Manager | macOS Keychain | Secret Service (GNOME Keyring, KWallet, ...) |
| Needs | Nothing extra | The system may ask to allow access to the keychain; that is your decision | A running Secret Service and `libsecret`. Headless servers usually have none |
| No keychain? | The plugin refuses to connect | Same | Same. You can opt in to a plain file with `--insecure-file-store`; it warns every time. The setup page then says "a plain file", not "keychain" |
| Opening the page | Default browser | Default browser | Needs `xdg-open`; otherwise copy the printed address by hand |
| Shell | PowerShell or Git Bash | Terminal | Terminal |
| Local data (no secrets) | `%USERPROFILE%\.config\authorize-everything` | `~/.config/authorize-everything` | `~/.config/authorize-everything` |

The commands in this guide are the same everywhere. Paths use `/` in the examples; Windows accepts both.

### 6. Common problems

| What you see | Why | What to do |
|---|---|---|
| `authorize-everything` shows **Connection closed** or "failed to connect" in Claude Code | Usually `dist/` is missing, or Node is older than 20. (Older copies of this plugin also failed when Claude Code was started inside the plugin folder, because the server was declared in a root `.mcp.json`; it now lives in `.claude-plugin/plugin.json`, and both ways of starting were checked.) | Run `npm run build` and `node --version`. If you have an old copy, update it. |
| `Cannot find module .../dist/...` | You skipped `npm run build`. | `npm install` then `npm run build`. |
| `doctor` says the keychain is **unavailable** | No keychain service (typical on a Linux server). | Start a keyring service, or use `--insecure-file-store` knowing the file is not encrypted. |
| `port N is already in use; pick another with --port` | Another program uses the setup page's port. | Leave `--port` off (a free port is chosen) or pick another number. For Facebook/Instagram sign-in: `--callback-port`, and the same port must be in your app's settings. |
| `Confirm the hosts first.` | The "I checked these hosts" box is not ticked. | Tick it. It is how you approve where your key may be sent. |
| `The test call failed, nothing was saved.` | Wrong, expired or too-narrow token, or the wrong profile id. | Create a new token with the permissions you ticked, then try again. Nothing was stored. |
| `Timed out. Nothing was saved.` | The 10-minute page closed. | Run the connect command again. |
| `Connect with this plugin anyway?` | An official connector may exist. | Check the directory it prints, then answer. `--yes` or `--skip-registry-check` skips the question. |
| npm says "running scripts is disabled on this system" (PowerShell) | PowerShell's script policy blocks `npm.ps1`. | Use `npm.cmd install`, or run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` once. |
| `npm install` cannot reach the registry | Network, proxy or firewall. | Fix npm's network settings; nothing in this project needs another network. |
| The page does not open | No default browser or `xdg-open`. | Copy the printed `http://127.0.0.1:...` address into a browser on the same computer. |

If something else is wrong, run `node dist/cli.js doctor` first.

### 7. Remove everything

1. Delete the saved keys and connections:

   ```sh
   node dist/cli.js disconnect --all
   ```

   It lists what it will delete and asks first (`--yes` skips the question, `--no-browser` stops it from opening the revoke pages). One connection only: `node dist/cli.js disconnect meta-instagram`.
2. Deleting local keys does **not** revoke the key at the provider. Open each provider's revoke page (the command prints it and opens it) and remove the access there, or delete the system user token in Business Settings.
3. Stop passing `--plugin-dir` and delete the plugin folder. The folder `~/.config/authorize-everything` (Windows: `%USERPROFILE%\.config\authorize-everything`) holds only non-secret details such as connection names and expiry dates; delete it too if you want.

Keys stay in your keychain until you run step 1, even after the plugin folder is gone. `node dist/cli.js keys` shows what is left.

### 8. What is not verified yet

- It has not been run against a real Meta, Instagram or Ads account; the tests use fake servers.
- macOS and Linux have not been tested, and CI has not run yet.
- Whether Claude Code's hook "ask" overrides an allow rule you set yourself is not documented by Claude Code. It was tested (it does, in `default` and `acceptEdits` modes; modes that skip all prompts were not tested). See [security.md](security.md).

---

## Türkçe

**authorize-everything**'ı kendi bilgisayarındaki bir kopyadan çalıştırmak için adım adım rehber. **v0.1 yalnızca yerel kopyadan kurulur.** Eklenti yayımlanmadı ve derlenmiş dosyalar (`dist/`) depoda tutulmuyor; onları kendin derlersin (2. adım). `npm` / `npx` ile kurulum v0.2 planıdır; paket, yanlışlıkla npm'e yayımlanmasın diye bilerek `private` işaretli. Her şey önce Windows için yazıldı; macOS ve Linux notları **henüz denenmedi** diye işaretli.

### 1. Gerekenler

| Gereken | Kontrol | Not |
|---|---|---|
| Node.js **22.19 veya üstü** | `node --version` | Node 20 desteklenmez (HTTP istemcisi 22.19 ister). Node 24 üzerinde geliştirildi; CI 22 ve 24 ile çalışır. [nodejs.org](https://nodejs.org) adresinden, Windows'ta `winget install OpenJS.NodeJS.LTS`, macOS'ta `brew install node` ile kurulur. |
| npm | `npm --version` | Node ile gelir. |
| Git | `git --version` | Yalnızca depoyu klonlamak için. Klasörü zip olarak da indirebilirsin. |
| Claude Code | `claude --version` | Yazma koruması bir kanca ayarı (`onFailure: block`) kullanır; **2.1.295 veya üstü** gerekir. |
| Çalışan bir işletim sistemi anahtar zinciri | `node dist/cli.js doctor` (2. adımdan sonra) | Windows Kimlik Bilgisi Yöneticisi, macOS Anahtar Zinciri veya Linux Secret Service. [İşletim sistemi tablosuna](#5-windows-macos-ve-linux) bak. |
| Bir tarayıcı | | Kurulum sayfası `127.0.0.1` üzerinde, yani kendi bilgisayarında açılır. |

Ayrıca sağlayıcıda kendi anahtarın ya da geliştirici uygulaman olmalı (örneğin bir Meta sistem kullanıcısı anahtarı). Eklenti senin yerine giriş yapmaz ve hesap parolanı istemez.

### 2. Kodu al ve derle

```sh
git clone <depo-adresi> authorize-everything
cd authorize-everything
npm install
npm run build
node dist/cli.js doctor
```

- `npm install` bağımlılıkları indirir. (`npm ci`, `package-lock.json` içindeki sürümlerin birebir aynısını kurar; tekrarlanabilir kurulum istiyorsan onu kullan.)
- `npm run build` `dist/` klasörünü oluşturur. **Bunsuz eklenti çalışmaz**, çünkü ağ geçidi ve güvenlik kancası `dist/` içinden çalışır.
- `doctor` Node'u, anahtar zincirini ve her tarifi kontrol eder. Her satır `ok` demeli (`warn` kendini açıklar). Daha sonra `--online` eklersen kayıtlı her bağlantı için salt okunur bir deneme çağrısı da yapar.

### 3. Eklentiyi Claude Code'a yükle

Normalde çalıştığın klasörden (ya da herhangi bir klasörden) Claude Code'u eklenti klasörüyle başlat:

```sh
claude --plugin-dir /eklenti/klasorunun/yolu/authorize-everything
```

Claude Code'u eklenti klasörünün içinde başlatıp `claude --plugin-dir .` da yazabilirsin; ikisi de çalışır.

`--plugin-dir` eklentiyi yalnızca o oturum için yükler. Genel olarak hiçbir şey kurulmaz, Claude Code ayarlarına hiçbir şey eklenmez. `/authorize-everything:` yazınca dört beceri çıkar: `connect`, `keys`, `permissions-audit`, `disconnect`. Claude Code her eklenti becerisinin önüne eklenti adını koyar; tam adlar `/authorize-everything:connect` gibidir.

### 4. İlk uygulamanı bağla

1. Claude Code'da:

   ```
   /authorize-everything:connect meta-instagram
   ```

   Önce resmi bir bağlayıcı var mı diye bakar (herkese açık kayıtlar, doğrulanmamış ipuçları olarak gösterilir). Bulursa *"Connect with this plugin anyway?"* diye sorar. Cevabı sen ver.
2. `127.0.0.1` üzerinde bir adres yazdırır ve açar. Anahtarını **o sayfaya yaz, sohbete asla**. Sayfada dört ekran var:

   | Ekran | Ne yaparsın |
   |---|---|
   | **connect.** | Nasıl giriş yapacağını seç (örneğin "System user token" ya da "Facebook Login"). |
   | **permissions.** | Yalnızca gerekenleri işaretle. Yazma izinleri varsayılan olarak kapalıdır ve "High risk" diye işaretlidir. |
   | **key.** | Numaralı adımları izle, anahtarı yapıştır, "I checked these hosts" kutusunu işaretle, **Save and test**'e bas. Giriş yöntemi için düğme **Continue to sign in** der; sağlayıcının kendi sayfası açılır ve orada "İzin ver"e **sen** basarsın. |
   | **connected.** | Deneme çağrısını, yazma erişiminin açık olup olmadığını ve anahtarın ne zaman biteceğini gösterir. |

   Ekran görüntüleri yukarıdaki İngilizce bölümde.

   Anahtar doğrudan anahtar zincirine gider. Sayfa 10 dakika yaşar, sonra kendiliğinden kapanır ve hiçbir şey kaydetmez.
3. Kaydedildiğini kontrol et:

   ```
   /authorize-everything:keys
   ```

   Her bağlantıyı maskelenmiş anahtar, izinler, yazma erişimi durumu ve bitiş tarihiyle görürsün. Claude Code olmadan: `node dist/cli.js keys`.
4. Claude'a salt okunur bir şey sor, örneğin "son Instagram gönderilerimi listele". Claude Code her değişiklikten önce sana sorar.

Aynı uygulama için ikinci hesap: `--profile <ad>` ekle, örneğin `/authorize-everything:connect meta-instagram --profile musteri-a`. (Profil adı küçük harf, rakam, `-` ve `_` içerebilir.)

### 5. Windows, macOS ve Linux

| | Windows 11 | macOS | Linux |
|---|---|---|---|
| Denendi mi | **Evet** | Henüz denenmedi | Henüz denenmedi |
| Anahtarlar nereye gider | Windows Kimlik Bilgisi Yöneticisi | macOS Anahtar Zinciri | Secret Service (GNOME Keyring, KWallet, ...) |
| Gerekenler | Ekstra bir şey yok | Sistem anahtar zincirine erişim izni isteyebilir; karar senin | Çalışan bir Secret Service ve `libsecret`. Ekransız sunucularda genelde yoktur |
| Anahtar zinciri yoksa | Eklenti bağlanmayı reddeder | Aynı | Aynı. `--insecure-file-store` ile düz dosyayı kendin seçebilirsin; her seferinde uyarır. Kurulum sayfası o zaman "anahtar zinciri" değil "düz dosya" der |
| Sayfanın açılması | Varsayılan tarayıcı | Varsayılan tarayıcı | `xdg-open` gerekir; yoksa yazdırılan adresi elle kopyala |
| Kabuk | PowerShell veya Git Bash | Terminal | Terminal |
| Yerel veriler (gizli bilgi yok) | `%USERPROFILE%\.config\authorize-everything` | `~/.config/authorize-everything` | `~/.config/authorize-everything` |

Bu rehberdeki komutlar her yerde aynıdır. Örneklerde yollar `/` ile yazıldı; Windows ikisini de kabul eder.

### 6. Sık karşılaşılan sorunlar

| Ne görüyorsun | Neden | Ne yapmalı |
|---|---|---|
| Claude Code'da `authorize-everything` için **Connection closed** ya da "failed to connect" | Genelde `dist/` yoktur ya da Node 22.19'dan eskidir (`ae doctor` bunu söyler). (Eklentinin eski kopyaları, Claude Code eklenti klasörünün içinde başlatılınca da hata veriyordu, çünkü sunucu kökteki `.mcp.json` içinde tanımlıydı; artık `.claude-plugin/plugin.json` içinde ve iki başlatma yolu da denendi.) | `npm run build` ve `node --version` çalıştır. Eski bir kopyan varsa güncelle. |
| `Cannot find module .../dist/...` | `npm run build`'i atladın. | `npm install` sonra `npm run build`. |
| `doctor` anahtar zincirinin **kullanılamadığını** söylüyor | Anahtar zinciri servisi yok (Linux sunucularında tipiktir). | Bir anahtar zinciri servisi başlat ya da dosyanın şifreli olmadığını bilerek `--insecure-file-store` kullan. |
| `port N is already in use; pick another with --port` | Başka bir program kurulum sayfasının portunu kullanıyor. | `--port`'u hiç yazma (boş bir port seçilir) ya da başka bir numara ver. Facebook/Instagram girişi için `--callback-port`; aynı port uygulama ayarlarında da yazılı olmalı. |
| `Confirm the hosts first.` | "I checked these hosts" kutusu işaretli değil. | İşaretle. Anahtarının gidebileceği yerleri bu şekilde onaylarsın. |
| `The test call failed, nothing was saved.` | Yanlış, süresi dolmuş ya da fazla dar yetkili anahtar, ya da yanlış profil kimliği. | İşaretlediğin izinlerle yeni bir anahtar üret, tekrar dene. Hiçbir şey kaydedilmedi. |
| `Timed out. Nothing was saved.` | 10 dakikalık sayfa kapandı. | Bağlama komutunu yeniden çalıştır. |
| `Connect with this plugin anyway?` | Resmi bir bağlayıcı olabilir. | Yazdırılan dizine bak, sonra cevapla. `--yes` ya da `--skip-registry-check` soruyu atlar. |
| PowerShell'de npm "running scripts is disabled on this system" diyor | PowerShell betik ilkesi `npm.ps1`'i engelliyor. | `npm.cmd install` kullan ya da bir kez `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` çalıştır. |
| `npm install` kayıt defterine ulaşamıyor | Ağ, vekil sunucu ya da güvenlik duvarı. | npm'in ağ ayarlarını düzelt; bu projede başka hiçbir şey ağa ihtiyaç duymaz. |
| Sayfa açılmıyor | Varsayılan tarayıcı ya da `xdg-open` yok. | Yazdırılan `http://127.0.0.1:...` adresini aynı bilgisayardaki bir tarayıcıya kopyala. |

Başka bir sorun varsa önce `node dist/cli.js doctor` çalıştır.

### 7. Her şeyi kaldır

1. Kayıtlı anahtarları ve bağlantıları sil:

   ```sh
   node dist/cli.js disconnect --all
   ```

   Silecekleri listeler ve önce sorar (`--yes` soruyu atlar, `--no-browser` iptal sayfalarının açılmasını engeller). Yalnızca bir bağlantı: `node dist/cli.js disconnect meta-instagram`.
2. Yerel anahtarları silmek anahtarı sağlayıcıda **iptal etmez**. Her sağlayıcının iptal sayfasını aç (komut adresi yazdırır ve açar) ve erişimi orada kaldır, ya da Business Settings'teki sistem kullanıcısı anahtarını sil.
3. `--plugin-dir` vermeyi bırak ve eklenti klasörünü sil. `~/.config/authorize-everything` klasörü (Windows: `%USERPROFILE%\.config\authorize-everything`) yalnızca bağlantı adları ve bitiş tarihleri gibi gizli olmayan bilgileri tutar; istersen onu da sil.

Anahtarlar, eklenti klasörü silinse bile 1. adımı çalıştırana kadar anahtar zincirinde kalır. `node dist/cli.js keys` geride neyin kaldığını gösterir.

### 8. Henüz doğrulanmayanlar

- Gerçek bir Meta, Instagram ya da Ads hesabıyla denenmedi; testler sahte sunucular kullanır.
- macOS ve Linux denenmedi, CI da henüz çalışmadı.
- Claude Code kancasının "ask" kararının, senin kendi yazdığın bir izin kuralını geçersiz kılıp kılmadığı belgelenmemiş. [security.md](security.md) dosyasına bak.
