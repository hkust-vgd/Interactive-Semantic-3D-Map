Alex Taiwan coral map

Open index.html in a WebGL-capable browser. If downloaded as a ZIP, extract the entire archive first.
The map opens looking straight down on the first reef section. Drag the map sideways or use Traverse along the transect. Shift-drag to orbit.
Select a labeled coral pin to see the cutout, source crop, and estimated growth form.
The map opens in Point cloud view with original colors. Turn on SLURPP color correction to recolor the reef, cutout, and source crop.
Choose Splats for the trained Gaussian model or Mesh for the reconstructed reef surface. Both use SLURPP colors and require WebGL 2. Mesh uses a bundled WebAssembly decoder. The overview loads first and higher detail streams by section.

The reef map contains 10,000,000 voxel-sampled points and 60 clickable coral instances.
The 40 added colonies were screened for repeated 3D support and reviewed against their source crops.
SAM3 sampled every fourth frame. The confidence cutoff was 0.42 for growth-form prompts and 0.52 for the general coral-colony prompt. Each added cutout matched at least four keyframes.
The point cloud overview uses 1,250,018 points. Detail loads by section.
The reconstruction uses WCT-33 checkpoint 1350 and resets TTT every five windows.
The full-transect Gaussian model has 2,604,846 splats and uses bundle-adjusted cameras for all 1,064 frames. WCT-33 points initialize nine overlapping training sections, fitted with adaptive densification using 1,027 SLURPP clear frames.
The compact mesh contains 3,959,458 triangles. It uses stereo depth from 356 bundle-adjusted views, fused with full-resolution WCT-33 depth. Detail loads in 24 sections.

