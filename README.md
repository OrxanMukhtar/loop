# LOOP — sosial paylaşım axını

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
- Mətn, foto və GIF paylaşımı, bəyənmələr və media ilə şərhlər serverdə hamı üçün ortaq saxlanır.
- Paylaşım və şərhlərdə 4 media elementinədək əlavə etmək olar; yüklənən fayl 20 MB-a qədər ola bilər.
- Yerli serverdə şəkillər və GIF-lər `data/uploads/` qovluğunda saxlanır. Vercel-də media Blob yaddaşına yüklənir.
- Session cookie `HttpOnly` və `SameSite=Lax`-dır; production-da `Secure` avtomatik aktivləşir.

## Hamıya açmaq

Docker image-i HTTPS və davamlı disk verən Node/Docker hosta yerləşdir. `NODE_ENV=production` saxla, davamlı volume-u `/data`-ya bağla. Bu halda açıq qeydiyyat, paylaşım, like və media ilə şərhlər bütün ziyarətçilər üçün ortaq olur. Tək server instansı nəzərdə tutulub; bir neçə instans üçün ortaq SQL bazası və obyekt storage adapteri lazımdır.
