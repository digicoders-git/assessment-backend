import mongoose from "mongoose";
import resultModel from "../Models/resultModel.js";
import studentModel from "../Models/studentModel.js";
import remarkModel from "../Models/remarkModel.js";
import assessmentModel from "../Models/assesmentModel.js";
import certificateModel from "../Models/certificateModel.js";
import assesmentQuestionIdModel from "../Models/assesmentQuestionsModel.js";
import questionModel from "../Models/questionModel.js";
import topicModel from "../Models/topic.js";
import { toKolkataTime } from "../utils/timezoneHelper.js";
import ExcelJS from "exceljs";
import axios from "axios";
import { createCanvas, loadImage } from "canvas";
import fs from "fs";
import path from "path";


// create result

export const createResult = async (req, res) => {
  try {
    let {
      student,
      assesmentQuestions,
      answers = [],
      total,
      attempted,
      unattempted,
      correct,
      incorrect,
      marks,
      duration // "mm:ss"
    } = req.body;

    marks = Number(marks);

    if (
      !student ||
      !assesmentQuestions ||
      total === undefined ||
      attempted === undefined ||
      unattempted === undefined ||
      correct === undefined ||
      incorrect === undefined ||
      Number.isNaN(marks) ||
      !duration
    ) {
      return res.status(400).json({
        success: false,
        message: "All required fields must be provided correctly"
      });
    }

    // BLOCK same student + same assessment
    const alreadySubmitted = await resultModel.findOne({
      student,
      assesmentQuestions
    });

    if (alreadySubmitted) {
      return res.status(409).json({
        success: false,
        message: "Result already submitted for this student"
      });
    }

    // student check
    const studentData = await studentModel.findById(student);
    if (!studentData) {
      return res.status(404).json({
        success: false,
        message: "Student not found"
      });
    }

    // check reattempt (same mobile + same assessment)
    const previousAttempt = await resultModel
      .findOne({ assesmentQuestions })
      .populate("student");

    const isReattempt =
      previousAttempt &&
      previousAttempt.student.mobile === studentData.mobile;

    // create result
    const newResult = await resultModel.create({
      student,
      assessmentCode:studentData.code,
      assesmentQuestions,
      answers,
      total,
      attempted,
      unattempted,
      correct,
      incorrect,
      marks,
      duration,
      rank: isReattempt ? null : 0
    });

    // ONLY FIRST ATTEMPTS → RANK CALCULATION
    if (!isReattempt) {
      const rankedResults = await resultModel.aggregate([
        {
          $match: {
            assesmentQuestions: new mongoose.Types.ObjectId(assesmentQuestions),
            rank: { $ne: null }
          }
        },

        // convert duration "mm:ss" → seconds
        {
          $addFields: {
            durationSeconds: {
              $add: [
                {
                  $multiply: [
                    {
                      $toInt: {
                        $arrayElemAt: [{ $split: ["$duration", ":"] }, 0]
                      }
                    },
                    60
                  ]
                },
                {
                  $toInt: {
                    $arrayElemAt: [{ $split: ["$duration", ":"] }, 1]
                  }
                }
              ]
            }
          }
        },

        { $sort: { marks: -1, durationSeconds: 1 } }
      ]);

      // assign ranks
      for (let i = 0; i < rankedResults.length; i++) {
        await resultModel.findByIdAndUpdate(rankedResults[i]._id, {
          rank: i + 1
        });
      }
    }

    return res.status(201).json({
      success: true,
      message: isReattempt
        ? "Reattempt submitted successfully"
        : "Result submitted successfully",
      result: newResult
    });

  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message
    });
  }
};


// getallresult

// get result by assesment

export const getResultsByAssessmentId = async (req, res) => {
  try {
    const { id } = req.params;

    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid assessmentId" });
    }

    const aqDocs = await mongoose.model("assesmentQuestion").find({ assesmentId: id }, "_id");
    const aqIds = aqDocs.map(d => d._id);

    const { college, year, course, search = "", page = 1, limit = 10 } = req.query;
    const skip = (parseInt(page) - 1) * parseInt(limit);

    // Base pipeline - match by assesmentQuestions directly using index!
    const basePipeline = [
      { $match: { assesmentQuestions: { $in: aqIds } } },
      {
        $lookup: {
          from: "assessments",
          pipeline: [
            { $match: { _id: new mongoose.Types.ObjectId(id) } }
          ],
          as: "assessment"
        }
      },
      { $unwind: "$assessment" },
      {
        $lookup: {
          from: "students",
          localField: "student",
          foreignField: "_id",
          as: "student"
        }
      },
      { $unwind: "$student" }
    ];

    const escapeRegExp = (string) => {
      return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    };

    // Apply filters
    const matchFilter = {};
    if (college && college !== "all") matchFilter["student.college"] = { $regex: escapeRegExp(college.trim()), $options: "i" };
    
    if (year && year !== "all") {
      const yearPattern = String(year).split(",").map(y => y.trim()).filter(Boolean).map(escapeRegExp).join("|");
      if (yearPattern) {
        matchFilter["student.year"] = { $regex: yearPattern, $options: "i" };
      }
    }
    
    if (course && course !== "all") {
      const coursePattern = String(course).split(",").map(c => c.trim()).filter(Boolean).map(escapeRegExp).join("|");
      if (coursePattern) {
        matchFilter["student.course"] = { $regex: coursePattern, $options: "i" };
      }
    }

    if (search && search.trim()) {
      const s = search.trim();
      const orConds = [{ "student.name": { $regex: s, $options: "i" } }];
      const digits = s.replace(/\D/g, "");
      if (digits) orConds.push({ "student.mobile": Number(digits) });
      matchFilter["$or"] = orConds;
    }
    if (Object.keys(matchFilter).length) basePipeline.push({ $match: matchFilter });

    // Group by mobile
    basePipeline.push({
      $group: {
        _id: "$student.mobile",
        results: { $push: "$$ROOT" }
      }
    });

    basePipeline.push({
      $project: {
        results: 1
      }
    });

    // Native query without any MongoDB sorting - completely immune to memory limit errors!
    const allData = await resultModel.collection.aggregate(basePipeline).toArray();

    const firstSubmission = [];
    const reattempt = [];

    allData.forEach(item => {
      if (item.results && item.results.length > 0) {
        // Sort chronologically in JS
        item.results.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
        firstSubmission.push(item.results[0]);
        if (item.results.length > 1) {
          reattempt.push(...item.results.slice(1));
        }
      }
    });

    const durationToSeconds = (duration) => {
      if (!duration || duration === "N/A") return 999999;
      const parts = String(duration).split(':').map(Number);
      if (parts.length === 2) return parts[0] * 60 + parts[1];
      if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
      return Number(duration) || 999999;
    };

    // Sort globally by score descending and duration ascending
    firstSubmission.sort((a, b) => {
      const marksA = Number(a.marks) || 0;
      const marksB = Number(b.marks) || 0;
      if (marksB !== marksA) {
        return marksB - marksA;
      }
      return durationToSeconds(a.duration) - durationToSeconds(b.duration);
    });

    // Assign global ranks
    firstSubmission.forEach((item, index) => {
      item.rank = index + 1;
    });

    const totalCount = firstSubmission.length;
    const totalReattempts = reattempt.length;

    // Paginate in memory
    const paginatedFirstSubmission = firstSubmission.slice(skip, skip + parseInt(limit));
    const paginatedReattempts = reattempt.slice(skip, skip + parseInt(limit));

    // Fetch and attach remarks for the paginated subset of results
    const paginatedFirstIds = paginatedFirstSubmission.map(r => r._id);
    const paginatedReattemptIds = paginatedReattempts.map(r => r._id);
    const allResultIds = [...paginatedFirstIds, ...paginatedReattemptIds];

    const allRemarks = await remarkModel.find({ result: { $in: allResultIds } })
      .populate("admin", "userName")
      .sort({ createdAt: -1 });

    // Group remarks by result ID in JS
    const remarksByResult = {};
    allRemarks.forEach(rem => {
      const rId = String(rem.result);
      if (!remarksByResult[rId]) {
        remarksByResult[rId] = [];
      }
      remarksByResult[rId].push({
        _id: rem._id,
        text: rem.text,
        status: rem.status,
        adminName: rem.admin?.userName || "N/A",
        createdAt: rem.createdAt
      });
    });

    const assessmentName = firstSubmission?.[0]?.assessment?.assessmentName || null;
    const certificateName = firstSubmission?.[0]?.assessment?.certificateName || null;

    const clean = doc => {
      const { assesmentQuestions, assessment, answers, questions, topics, ...rest } = doc;
      const rId = String(doc._id);
      rest.remarks = remarksByResult[rId] || [];
      rest.remarksCount = rest.remarks.length;
      rest.latestRemark = rest.remarks[0] || null;
      return rest;
    };

    return res.status(200).json({
      success: true,
      assessmentName,
      certificateName,
      firstSubmission: paginatedFirstSubmission.map(clean),
      reattempt: paginatedReattempts.map(clean),
      reattemptTotal: totalReattempts,
      pagination: {
        total: totalCount,
        page: parseInt(page),
        limit: parseInt(limit),
        totalPages: Math.ceil(totalCount / parseInt(limit))
      }
    });

  } catch (error) {
    return res.status(500).json({ success: false, message: "Internal server error", error: error.message });
  }
};

// get by number (Student Assessment History)

export const getResultsByMobile = async (req, res) => {
  try {
    const { mobile } = req.params;

    if (!mobile) {
      return res.status(400).json({
        success: false,
        message: "Mobile number is required"
      });
    }

    // 1️⃣ Find ALL registrations with this mobile number (newest first)
    const students = await studentModel.find({ mobile }).sort({ createdAt: -1 });

    if (!students || students.length === 0) {
      return res.status(404).json({
        success: false,
        message: "No student records found with this mobile number"
      });
    }

    // 2️⃣ Extract student IDs
    const studentIds = students.map(stu => stu._id);

    // 3️⃣ Find ALL results + POPULATE details
    const results = await resultModel
      .find({ student: { $in: studentIds } })
      .populate("student")
      .populate({
        path: "assesmentQuestions",
        populate: {
          path: "assesmentId"
        }
      })
      .populate("answers.question")
      .sort({ createdAt: -1 });

    // Map results by studentId string
    const resultMap = new Map();
    results.forEach(r => {
      const sId = r.student?._id ? r.student._id.toString() : r.student?.toString();
      if (sId) resultMap.set(sId, r);
    });

    // Fetch assessment metadata for all unique assessment codes
    const codes = [...new Set(students.map(s => s.code).filter(Boolean))];
    const assessments = await assessmentModel.find({ assessmentCode: { $in: codes } });
    const asmtMap = new Map();
    assessments.forEach(a => asmtMap.set(a.assessmentCode, a));

    const baseUrl = process.env.CERT_BASE_URL || "https://assessmentapinew.thedigicoders.com";

    // Build comprehensive assessment history list
    const history = students.map(stu => {
      const resDoc = resultMap.get(stu._id.toString());
      const asmt = asmtMap.get(stu.code);
      const hasCert = Boolean(asmt?.generateCertificate || asmt?.certificateName || stu.certificate);
      const isCertOnly = Boolean(asmt?.certificateOnly);

      return {
        studentId: stu._id,
        assessmentId: asmt?._id || null,
        assessmentCode: stu.code,
        assessmentName: asmt?.assessmentName || stu.code || "Assessment",
        college: stu.college,
        course: stu.course,
        year: stu.year,
        date: stu.createdAt,
        status: resDoc ? "Completed" : (isCertOnly ? "Certificate Available" : "Registered"),
        marks: resDoc ? resDoc.marks : null,
        total: resDoc ? resDoc.total : (asmt?.totalQuestions ?? null),
        attempted: resDoc ? resDoc.attempted : null,
        correct: resDoc ? resDoc.correct : null,
        incorrect: resDoc ? resDoc.incorrect : null,
        rank: resDoc ? resDoc.rank : null,
        hasCertificate: hasCert,
        certificateDownloadUrl: hasCert ? `${baseUrl}/admin/result-certificate/${stu._id}` : null,
        studentCertificate: stu.certificate || null,
        resultId: resDoc ? resDoc._id : null
      };
    });

    return res.status(200).json({
      success: true,
      totalStudents: students.length,
      totalResults: results.length,
      totalAssessments: history.length,
      history,
      results
    });

  } catch (error) {
    console.error("GET RESULTS BY MOBILE ERROR:", error);
    return res.status(500).json({
      success: false,
      message: error.message
    });
  }
};



// get result by student 
export const getResultsByStudent = async (req, res) => {
  try {
    const { id } = req.params;

    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid studentId"
      });
    }

    const results = await resultModel
      .find({ student: id })
      .populate("student")
      .populate({
        path: "answers.question",
        populate: { path: "topic" }
      })
      .sort({ createdAt: -1 }).populate({
        path: "assesmentQuestions",
        populate: {
          path: "assesmentId",
          select: "assessmentName"
        }
      })

    const formattedResults = results.map(result => ({
      //  RESULT basic fields
      _id: result._id,
      student: result.student,
      assessmentQuestions: result.assesmentQuestions,

      total: result.total,
      attempted: result.attempted,
      unattempted: result.unattempted,
      correct: result.correct,
      incorrect: result.incorrect,

      marks: result.marks,
      duration: result.duration,
      rank: result.rank,

      //  RESULT createdAt (Kolkata)
      createdAt: toKolkataTime(result.createdAt),
      updatedAt: toKolkataTime(result.updatedAt),

      //  QUESTIONS + ANSWERS
      questions: result.answers.map(ans => ({
        _id: ans.question?._id,
        question: ans.question?.question,
        options: ans.question?.options,
        selectedOption: ans.selectedOption,
        isCorrect: ans.isCorrect,
        topic: ans.question?.topic
      }))
    }));

    return res.status(200).json({
      success: true,
      count: formattedResults.length,
      results: formattedResults
    });

  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message
    });
  }
};




// =====================================================================
// SERVER-SIDE CERTIFICATE GENERATION & DIRECT DOWNLOAD
// =====================================================================
const drawText = (ctx, canvas, value, config) => {
  if (!config || !value) return;

  const canvasWidth = canvas.width;
  const canvasHeight = canvas.height;

  let fontSize = 20;
  if (typeof config.fontSize === "string") fontSize = parseInt(config.fontSize, 10);
  else if (typeof config.fontSize === "number") fontSize = config.fontSize;

  const weight = config.bold ? "700" : "400";
  const style = config.italic ? "italic" : "normal";
  const family = config.fontFamily || "sans-serif";

  ctx.font = `${style} ${weight} ${fontSize}px "${family}", sans-serif`;
  ctx.fillStyle = config.textColor || "#000";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  const parsePos = (pos, base) => {
    if (!pos) return base / 2;
    const val = parseFloat(pos);
    if (isNaN(val)) return base / 2;
    return pos.toString().includes("%") ? (val / 100) * base : val;
  };

  const x = parsePos(config.horizontalPosition, canvasWidth);
  const y = parsePos(config.verticalPosition, canvasHeight);

  ctx.fillText(value, x, y);

  if (config.underline) {
    const textWidth = ctx.measureText(value).width;
    ctx.beginPath();
    ctx.moveTo(x - textWidth / 2, y + fontSize / 2);
    ctx.lineTo(x + textWidth / 2, y + fontSize / 2);
    ctx.strokeStyle = ctx.fillStyle;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }
};

export const generateCertificate = async (req, res) => {
  try {
    const { studentId, assesmentId } = req.params;

    if (!studentId || !mongoose.Types.ObjectId.isValid(studentId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid studentId"
      });
    }

    // 1. Fetch Student
    const student = await studentModel.findById(studentId);
    if (!student) {
      return res.status(404).json({ success: false, message: "Student not found" });
    }

    // If student already has an uploaded certificate URL, redirect directly
    if (student.certificate && student.certificate.startsWith("http")) {
      return res.redirect(student.certificate);
    }

    // 2. Fetch Assessment & Certificate Template
    let assessment = null;
    if (assesmentId && mongoose.Types.ObjectId.isValid(assesmentId)) {
      assessment = await assessmentModel.findById(assesmentId).populate("certificateName");
      if (!assessment) {
        const aq = await mongoose.model("assesmentQuestion").findById(assesmentId).populate({
          path: "assesmentId",
          populate: { path: "certificateName" }
        });
        if (aq?.assesmentId) assessment = aq.assesmentId;
      }
    }

    if (!assessment && student.code) {
      assessment = await assessmentModel.findOne({
        assessmentCode: student.code.toUpperCase()
      }).populate("certificateName");
    }

    if (!assessment || !assessment.certificateName) {
      return res.status(404).json({
        success: false,
        message: "Certificate not linked with this assessment"
      });
    }

    const certificate = assessment.certificateName;

    if (!certificate.certificateImage || !certificate.studentName) {
      return res.status(400).json({
        success: false,
        message: "Incomplete certificate configuration"
      });
    }

    // 3. Load Background Image
    let bgBuffer;
    const imgUrl = certificate.certificateImage;

    // Check if image is stored locally in uploads
    if (imgUrl.includes("/uploads/certificates/")) {
      const relPath = "uploads/certificates/" + imgUrl.split("/uploads/certificates/")[1];
      const localPath = path.join(process.cwd(), relPath);
      if (fs.existsSync(localPath)) {
        bgBuffer = fs.readFileSync(localPath);
      }
    }

    // Otherwise download via HTTP
    if (!bgBuffer) {
      const imageResponse = await axios.get(imgUrl, {
        responseType: "arraybuffer",
        timeout: 10000
      });
      bgBuffer = imageResponse.data;
    }

    // 4. Render on Canvas
    const bgImage = await loadImage(bgBuffer);
    const canvas = createCanvas(bgImage.width, bgImage.height);
    const ctx = canvas.getContext("2d");

    ctx.drawImage(bgImage, 0, 0);

    const capitalize = (txt) => {
      if (!txt) return "";
      return txt.toLowerCase().replace(/\b\w/g, l => l.toUpperCase());
    };

    // Draw Name
    drawText(ctx, canvas, capitalize(student.name), certificate.studentName);

    // Draw Assessment Name
    if (certificate.assessmentName) {
      drawText(ctx, canvas, assessment.assessmentName, certificate.assessmentName);
    }

    // Draw Assessment Code
    if (certificate.assessmentCode) {
      drawText(ctx, canvas, student.code || assessment.assessmentCode, certificate.assessmentCode);
    }

    // Draw College Name
    if (certificate.collegeName) {
      drawText(ctx, canvas, student.college, certificate.collegeName);
    }

    // Draw Date
    if (certificate.date) {
      const dateToUse = new Date(student.createdAt || Date.now()).toLocaleDateString("en-IN", {
        day: "2-digit",
        month: "2-digit",
        year: "numeric"
      });
      drawText(ctx, canvas, dateToUse, certificate.date);
    }

    const buffer = canvas.toBuffer("image/jpeg", { quality: 0.95 });
    const cleanFileName = `Certificate_${(student.name || "Student").replace(/\s+/g, "_")}.jpg`;

    res.set({
      "Content-Type": "image/jpeg",
      "Content-Disposition": `attachment; filename="${cleanFileName}"`,
      "Content-Length": buffer.length
    });

    return res.send(buffer);

  } catch (error) {
    console.error("CERTIFICATE DOWNLOAD ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Certificate generation failed: " + error.message
    });
  }
};


// download excel file 




// Helper: Build student match for aggregation

export const downloadAssessmentResultsExcel = async (req, res) => {
  try {
    const { id } = req.params;
    if (!id || !mongoose.Types.ObjectId.isValid(id))
      return res.status(400).json({ success: false, message: "Invalid assessmentId" });

    const { college, year, course, search } = req.query;

    const pipeline = [
      {
        $lookup: {
          from: "assesmentquestions",
          localField: "assesmentQuestions",
          foreignField: "_id",
          as: "assesmentQuestions",
        },
      },
      { $unwind: "$assesmentQuestions" },
      { $match: { "assesmentQuestions.assesmentId": new mongoose.Types.ObjectId(id) } },
      {
        $lookup: {
          from: "students",
          localField: "student",
          foreignField: "_id",
          as: "student",
        },
      },
      { $unwind: "$student" },
    ];

    const escapeRegExp = (string) => {
      return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    };

    const studentMatch = {};
    if (college && college !== "all") studentMatch["student.college"] = { $regex: escapeRegExp(college.trim()), $options: "i" };
    
    if (year && year !== "all") {
      const yearPattern = String(year).split(",").map(y => y.trim()).filter(Boolean).map(escapeRegExp).join("|");
      if (yearPattern) {
        studentMatch["student.year"] = { $regex: yearPattern, $options: "i" };
      }
    }
    
    if (course && course !== "all") {
      const coursePattern = String(course).split(",").map(c => c.trim()).filter(Boolean).map(escapeRegExp).join("|");
      if (coursePattern) {
        studentMatch["student.course"] = { $regex: coursePattern, $options: "i" };
      }
    }

    if (search && search.trim()) {
      const orConditions = [{ "student.name": { $regex: search, $options: "i" } }];
      const digits = search.replace(/\D/g, "");
      if (digits) orConditions.push({ "student.mobile": Number(digits) });
      studentMatch["$or"] = orConditions;
    }
    if (Object.keys(studentMatch).length) pipeline.push({ $match: studentMatch });

    // Project only needed fields to reduce memory
    pipeline.push({
      $project: {
        rank: 1,
        marks: 1,
        total: 1,
        duration: 1,
        createdAt: 1,
        "student.name": 1,
        "student.code": 1,
        "student.course": 1,
        "student.year": 1,
        "student.college": 1,
        "student.mobile": 1,
      }
    });

    pipeline.push({
      $group: {
        _id: "$student.mobile",
        firstSubmission: { $first: "$$ROOT" },
      },
    });

    const results = await resultModel.aggregate(pipeline, { allowDiskUse: true });

    const durationToSec = (d) => {
      if (!d) return 99999;
      const p = d.split(':').map(Number);
      return p.length === 2 ? p[0] * 60 + p[1] : p[0] * 3600 + p[1] * 60 + (p[2] || 0);
    };

    const finalResults = results
      .map((r) => r.firstSubmission)
      .filter(Boolean)
      .sort((a, b) => b.marks - a.marks || durationToSec(a.duration) - durationToSec(b.duration));

    // Build CSV in memory (much faster than ExcelJS for large data)
    const headers = ["Rank","Name","Code","Course","Year","College","Phone","Score","Duration","Date"];
    const escape = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;

    const lines = [headers.join(",")];
    finalResults.forEach((item, i) => {
      lines.push([
        i + 1,
        escape(item.student?.name),
        item.student?.code || "",
        escape(item.student?.course),
        escape(item.student?.year),
        escape(item.student?.college),
        item.student?.mobile || "",
        `${item.marks}/${item.total}`,
        item.duration || "",
        new Date(item.createdAt).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" }),
      ].join(","));
    });

    const csv = "\uFEFF" + lines.join("\n");

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", "attachment; filename=assessment-results.csv");
    res.setHeader("Content-Length", Buffer.byteLength(csv, "utf8"));
    return res.send(csv);

  } catch (error) {
    console.error("EXCEL DOWNLOAD ERROR:", error);
    return res.status(500).json({ success: false, message: "Failed to download", error: error.message });
  }
};