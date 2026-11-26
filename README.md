# Fold 8 Wallpapers

Transforma qualquer imagem em wallpaper **4K** otimizado para as telas do **Galaxy Z Fold 8** e **Z Fold 8 Ultra**.

- Upscale com IA (Real-ESRGAN via TensorFlow.js) rodando **no próprio aparelho** — offline, nada é enviado.
- Recorte por tela com arrastar / pinça para zoom, ou modo “Inteira + fundo desfocado”.
- Redimensionamento Lanczos3 + nitidez (unsharp mask) + ajuste leve de cor/contraste.
- Saída PNG (sem perdas) ou JPG 97%.

| Aparelho | Tela interna | Tela externa |
|---|---|---|
| Z Fold 8 | 2448 × 1848 (4:3) | 1248 × 1972 |
| Z Fold 8 Ultra | 2256 × 2504 | 1080 × 2520 |
| 4K UHD | 3840 × 2160 (ou 2160 × 3840) | — |

Cada card tem o botão ⟳ para girar a orientação se precisar.

## APK Android

Projeto em `android/` (WebView nativo empacotando `www/`). Extras no APK:

- **Salvar na galeria** → `Imagens/Fold8Wallpapers`
- **Definir como papel de parede** → abre o seletor do sistema (escolha tela principal/capa, bloqueio/início)
- Compartilhar uma foto da Galeria → “Fold 8 Wallpapers” abre direto no app

Build local (precisa Android SDK):

```bash
cd android && ./gradlew assembleRelease
```

APK em `android/app/build/outputs/apk/release/app-release.apk`. O GitHub Actions (`Build APK`) também gera o APK a cada push — baixe em *Actions → execução → Artifacts*.

O APK é assinado com chave de debug (instalação direta). Ao instalar, permita “instalar apps de fontes desconhecidas”.

## Web

Arquivos estáticos em `www/`. Para rodar local:

```bash
cd www && python3 -m http.server 8080
```

Bibliotecas e modelos ficam em `www/vendor/` (licenças em `www/vendor/licenses/`): TensorFlow.js (Apache-2.0), UpscalerJS + modelos ESRGAN (MIT), pica (MIT), JSZip (MIT/GPLv3).
