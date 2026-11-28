# Bundled models

## u2netp.onnx

U²-Net-p, the small salient-object network the Image section's **Auto** button
uses to find the subject of a photo (see `src/cutout.ts`). It runs in the
browser through onnxruntime-web; nothing is uploaded.

- Source: https://huggingface.co/BritishWerewolf/U-2-Netp (`onnx/model.onnx`),
  an ONNX export originally distributed with rembg.
- Original work: Qin et al., "U²-Net: Going Deeper with Nested U-Structure for
  Salient Object Detection" — https://github.com/xuebinqin/U-2-Net
- License: Apache-2.0.
- SHA-256 begins `309c8469258dda74`.
