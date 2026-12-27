# LOOP GIF otağı

## Başlatmaq

Node.js 20 və ya daha yeni versiya tələb olunur. `outputs` qovluğunda:

```sh
npm start
```

Sonra `http://localhost:3000` ünvanını aç. `PORT` mühit dəyişəni server portunu dəyişir.

Docker ilə:

```sh
docker compose up --build
```

Sonra `http://localhost:3000` ünvanını aç.

## Serverdə saxlanan məlumatlar

- Qeydiyyat, PIN hash-i və profil məlumatları `data/loop.json` faylında saxlanır.
- PIN-lər `scrypt` ilə salt olunaraq hash edilir.
- Paylaşımlar, like-lar və GIF rəyləri serverdə hamı üçün ortaq saxlanır.
- Telefondan yüklənən GIF-lər `data/uploads/` qovluğunda qalır (20 MB-a qədər).
- Session cookie `HttpOnly` və `SameSite=Lax`-dır; production-da `Secure` avtomatik aktivləşir.

## Hamıya açmaq

Docker image-i HTTPS və davamlı disk verən Node/Docker hosta yerləşdir. `NODE_ENV=production` saxla, davamlı volume-u `/data`-ya bağla. Bu halda açıq qeydiyyat, paylaşım, like və GIF rəyləri bütün ziyarətçilər üçün ortaq olur. Tək server instansı nəzərdə tutulub; bir neçə instans üçün ortaq SQL bazası və obyekt storage adapteri lazımdır.
