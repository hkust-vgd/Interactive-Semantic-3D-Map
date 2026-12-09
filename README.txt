Alex Taiwan coral map

Open index.html in a WebGL-capable browser. If downloaded as a ZIP, extract the entire archive first.
The map opens looking straight down on the first reef section. Drag the map sideways or use Traverse along the transect. Shift-drag to orbit.
Select a labeled coral pin to see the cutout, source crop, and estimated growth form.
The map opens in Point cloud view with original colors. Turn on SLURPP color correction to recolor the reef, cutout, and source crop.
Choose Splats to view the trained Gaussian model. It loads on demand, uses SLURPP colors, and requires WebGL 2.

The reef map contains 10,000,000 voxel-sampled points and 60 clickable coral instances.
The 40 added colonies were screened for repeated 3D support and reviewed against their source crops.
SAM3 sampled every fourth frame. The confidence cutoff was 0.42 for growth-form prompts and 0.52 for the general coral-colony prompt. Each added cutout matched at least four keyframes.
The point cloud overview uses 1,250,018 points. Detail loads by section.
The reconstruction uses WCT-33 checkpoint 1350 and resets TTT every five windows.
The 516,534 Gaussians were initialized from voxel-sampled points in the WCT-33 map and fitted to 1,027 registered SLURPP clear frames with the WCT-33 cameras.

