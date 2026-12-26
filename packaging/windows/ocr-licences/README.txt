Text recognition (OCR) components in resources\ocr
==================================================

Paperwright starts tesseract.exe as a separate program. It and the libraries it loads come unchanged from the Windows build of
Tesseract published by Mannheim University Library (https://github.com/UB-Mannheim/tesseract). Each licence is in the file named here.

Component                 File(s)                              Licence text                  Source code
Tesseract                 tesseract.exe, libtesseract-5.dll    tesseract.txt                 https://github.com/tesseract-ocr/tesseract
Language data             tessdata\*.traineddata               tesseract.txt (Apache-2.0)    https://github.com/tesseract-ocr/tessdata_fast
Leptonica                 libleptonica-6.dll                   leptonica.txt                 https://github.com/DanBloomberg/leptonica
libarchive                libarchive-13.dll                    libarchive.txt                https://github.com/libarchive/libarchive
libb2                     libb2-1.dll                          libb2.txt                     https://github.com/BLAKE2/libb2
bzip2                     libbz2-1.dll                         bzip2.txt                     https://sourceware.org/bzip2/
OpenSSL                   libcrypto-3-x64.dll                  openssl.txt                   https://github.com/openssl/openssl
libdeflate                libdeflate.dll                       libdeflate.txt                https://github.com/ebiggers/libdeflate
Expat                     libexpat-1.dll                       expat.txt                     https://github.com/libexpat/libexpat
giflib                    libgif-7.dll                         giflib.txt                    https://sourceforge.net/projects/giflib/
GNU libiconv              libiconv-2.dll                       lgpl-2.1.txt                  https://ftp.gnu.org/gnu/libiconv/
JBIG-KIT                  libjbig-0.dll                        gpl-2.0.txt (or any later)    https://www.cl.cam.ac.uk/~mgk25/jbigkit/
libjpeg-turbo             libjpeg-8.dll                        jpeg-turbo.txt, jpeg-turbo-ijg.txt  https://github.com/libjpeg-turbo/libjpeg-turbo
LERC                      libLerc.dll                          lerc.txt                      https://github.com/Esri/lerc
LZ4                       liblz4.dll                           lz4.txt                       https://github.com/lz4/lz4
XZ Utils (liblzma)        liblzma-5.dll                        xz.txt, xz-0bsd.txt           https://github.com/tukaani-project/xz
OpenJPEG                  libopenjp2-7.dll                     openjpeg.txt                  https://github.com/uclouvain/openjpeg
libpng                    libpng16-16.dll                      libpng.txt                    https://github.com/pnggroup/libpng
LibTIFF                   libtiff-6.dll                        libtiff.txt                   https://gitlab.com/libtiff/libtiff
WebP                      libwebp-7.dll, libwebpmux-3.dll,     libwebp.txt                   https://github.com/webmproject/libwebp
                          libsharpyuv-0.dll
Zstandard                 libzstd.dll                          zstd.txt                      https://github.com/facebook/zstd
zlib                      zlib1.dll                            zlib.txt                      https://github.com/madler/zlib
GCC runtime               libgcc_s_seh-1.dll, libstdc++-6.dll  gpl-3.0.txt with              https://gcc.gnu.org/
                                                               gcc-runtime-exception.txt
MinGW-w64, winpthreads    libwinpthread-1.dll                  mingw-w64-runtime.txt,        https://github.com/mingw-w64/mingw-w64
                                                               winpthreads.txt

This list is a working inventory, not a legal clearance. packaging\windows\ocr-licences in the source code holds the same files.
