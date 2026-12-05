//! gzip 编解码。
//!
//! 只做字节层压缩，不关心内容。用 gzip 而不是 zip：
//! 单文件流、没有目录结构，也就不需要 zip-slip 那套路径穿越防护。

use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use std::io::{Read, Write};

use super::SyncError;

/// 把 JSON 字节压成 gzip。
pub fn gzip(bytes: &[u8]) -> Result<Vec<u8>, SyncError> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(bytes)?;
    Ok(encoder.finish()?)
}

/// 解压 gzip 字节。
pub fn gunzip(bytes: &[u8]) -> Result<Vec<u8>, SyncError> {
    let mut decoder = GzDecoder::new(bytes);
    let mut out = Vec::new();
    decoder.read_to_end(&mut out)?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 压缩往返保持字节一致() {
        let source = format!(r#"{{"fill":"{}"}}"#, "重复".repeat(200));
        let source = source.as_bytes();
        let packed = gzip(source).unwrap();
        assert!(packed.len() < source.len(), "重复内容应被压缩");
        assert_eq!(gunzip(&packed).unwrap(), source);
    }

    #[test]
    fn 非法输入返回编解码错误() {
        let error = gunzip(b"not-a-gzip-stream").unwrap_err();
        assert_eq!(error.code(), "SYNC_CODEC_ERROR");
    }
}
