Text recognition (OCR) components in resources\ocr
==================================================

Paperwright starts tesseract.exe as a separate program. It and the libraries it loads come unchanged from the Windows build of
Tesseract published by Mannheim University Library (https://github.com/UB-Mannheim/tesseract). Each licence is in the file named here.

Component                 Version           File(s)                              Licence text                  Source code
Tesseract                 5.4.0.20240606    tesseract.exe, libtesseract-5.dll    tesseract.txt                 https://github.com/tesseract-ocr/tesseract
Language data             4.1.0 (deu, fra)  tessdata\*.traineddata               tesseract.txt (Apache-2.0)    https://github.com/tesseract-ocr/tessdata_fast
Leptonica                 1.84.1            libleptonica-6.dll                   leptonica.txt                 https://github.com/DanBloomberg/leptonica
libarchive                3.7.4             libarchive-13.dll                    libarchive.txt                https://github.com/libarchive/libarchive
libb2                     0.98.1            libb2-1.dll                          libb2.txt                     https://github.com/BLAKE2/libb2
bzip2                     1.0.8             libbz2-1.dll                         bzip2.txt                     https://sourceware.org/bzip2/
OpenSSL                   3.3.1             libcrypto-3-x64.dll                  openssl.txt                   https://github.com/openssl/openssl
libdeflate                1.20              libdeflate.dll                       libdeflate.txt                https://github.com/ebiggers/libdeflate
Expat                     2.6.2             libexpat-1.dll                       expat.txt                     https://github.com/libexpat/libexpat
giflib                    5.2.2             libgif-7.dll                         giflib.txt                    https://sourceforge.net/projects/giflib/
GNU libiconv              1.17              libiconv-2.dll                       lgpl-2.1.txt                  https://ftp.gnu.org/gnu/libiconv/
JBIG-KIT                  2.1               libjbig-0.dll                        gpl-2.0.txt (or any later)    https://www.cl.cam.ac.uk/~mgk25/jbigkit/
libjpeg-turbo             3.0.3             libjpeg-8.dll                        jpeg-turbo.txt, jpeg-turbo-ijg.txt  https://github.com/libjpeg-turbo/libjpeg-turbo
LERC                      4.0.0             libLerc.dll                          lerc.txt                      https://github.com/Esri/lerc
LZ4                       1.9.4             liblz4.dll                           lz4.txt                       https://github.com/lz4/lz4
XZ Utils (liblzma)        5.6.2             liblzma-5.dll                        xz.txt, xz-0bsd.txt           https://github.com/tukaani-project/xz
OpenJPEG                  2.5.2             libopenjp2-7.dll                     openjpeg.txt                  https://github.com/uclouvain/openjpeg
libpng                    1.6.43 with APNG  libpng16-16.dll                      libpng.txt                    https://github.com/pnggroup/libpng
LibTIFF                   4.6.0             libtiff-6.dll                        libtiff.txt                   https://gitlab.com/libtiff/libtiff
WebP                      1.4.0             libwebp-7.dll, libwebpmux-3.dll,     libwebp.txt                   https://github.com/webmproject/libwebp
                                            libsharpyuv-0.dll
Zstandard                 1.5.6             libzstd.dll                          zstd.txt                      https://github.com/facebook/zstd
zlib                      1.3.1             zlib1.dll                            zlib.txt                      https://github.com/madler/zlib
GCC runtime               14.1.0            libgcc_s_seh-1.dll, libstdc++-6.dll  gpl-3.0.txt with              https://gcc.gnu.org/
                                                                                 gcc-runtime-exception.txt
MinGW-w64, winpthreads    12.0.0, f977e1c   libwinpthread-1.dll                  mingw-w64-runtime.txt,        https://github.com/mingw-w64/mingw-w64
                                                                                 winpthreads.txt

The addresses above are the projects' own. The source code of exactly these versions, with the build recipes and changes of the
MSYS2 project that made the libraries, is in Paperwright-<version>-third-party-sources.zip, offered next to the installer at
https://github.com/sen732/paperwright/releases. JBIG-KIT, libiconv and the GCC runtime require that; the others are there as well.

This list is a working inventory, not a legal clearance. packaging\windows\ocr-licences in the source code holds the same files.
